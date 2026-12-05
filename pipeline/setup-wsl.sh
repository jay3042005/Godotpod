#!/bin/bash
# Install the iOS build toolchain into this WSL distro (Ubuntu/Debian). Every step is idempotent.
# Usage: setup-wsl.sh --step <id>|all [--godot-version 4.7.2] [--templates-tpz <wsl path to .tpz>]
# Steps: base_tools theos toolchain sdk_headers sdk_link dotnet wrappers godot_templates
# base_tools needs root: it uses sudo -n, and when that is not possible it fails with
#   @@{"type":"error","message":...,"needsRoot":true}; rerun that step with `wsl -d <distro> -u root`.
# Every other step must run as the normal distro user.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"

STEPS=(base_tools theos toolchain sdk_headers sdk_link dotnet wrappers godot_templates)

THEOS_GIT=https://github.com/theos/theos.git
# The L1ghtmann clang-11 + ld64-609 + ldid build Theos' installer ships ("v11.1.0-L3").
TOOLCHAIN_URL=https://github.com/L1ghtmann/llvm-project/releases/download/test-210562a/iOSToolchain-x86_64.tar.xz
# Only libswiftCompatibility*.a is taken from it: libgodot.a force-loads those Swift back-deploy libs.
SWIFT_TOOLCHAIN_URL=https://github.com/kabiroberai/swift-toolchain-linux/releases/download/v2.3.0/swift-5.8-ubuntu20.04.tar.xz
THEOS_SDKS_API=https://api.github.com/repos/theos/sdks/releases/latest
SDK_HEADERS_FALLBACK_URL=https://github.com/theos/sdks/releases/download/master-146e41f/iPhoneOS16.5.sdk.tar.xz
SDK_LINK_URL=https://github.com/xybp888/iOS-SDKs/releases/download/iOS26.5-SDKs/iPhoneOS26.5.sdk.zip
DOTNET_INSTALL_URL=https://dot.net/v1/dotnet-install.sh

STEP=""
GODOT_VERSION=""
TEMPLATES_TPZ=""
while [ $# -gt 0 ]; do
	case $1 in
		--step) STEP=$2; shift 2 ;;
		--godot-version) GODOT_VERSION=$2; shift 2 ;;
		--templates-tpz) TEMPLATES_TPZ=$2; shift 2 ;;
		*) die "unknown argument: $1" ;;
	esac
done
[ -n "$STEP" ] || die "--step <id>|all is required"
if [ "$STEP" != all ] && [[ " ${STEPS[*]} " != *" $STEP "* ]]; then die "unknown step: $STEP"; fi
if [ -n "$TEMPLATES_TPZ" ] && [ ! -f "$TEMPLATES_TPZ" ]; then die "--templates-tpz: no such file $TEMPLATES_TPZ"; fi

ERR_FILE=$(mktemp)
NEEDS_ROOT_FILE="$ERR_FILE.needs-root"
trap 'rm -f "$ERR_FILE" "$NEEDS_ROOT_FILE"' EXIT
bad() { printf '%s' "$1" >"$ERR_FILE"; log "error: $1"; exit 1; }

# download URL DEST STEP [PCT_FROM PCT_TO]: curl to DEST with @@progress from the growing file size.
download() {
	local url=$1 dest=$2 step=$3 from=${4:-0} to=${5:-100} total have pct last=-1 pid
	mkdir -p "$(dirname "$dest")"
	total=$(curl -sIL "$url" | tr -d '\r' | awk 'tolower($1)=="content-length:"{n=$2} END{print n+0}')
	log "download $url ($((total / 1048576)) MB)"
	rm -f "$dest.part"
	curl -fsSL --retry 3 -o "$dest.part" "$url" &
	pid=$!
	while kill -0 "$pid" 2>/dev/null; do
		sleep 2
		if [ "$total" -gt 0 ] && [ -f "$dest.part" ]; then
			have=$(stat -c%s "$dest.part")
			pct=$((from + (to - from) * have / total))
			if [ "$pct" != "$last" ]; then ev_progress "$step" "$pct"; last=$pct; fi
		fi
	done
	if ! wait "$pid"; then rm -f "$dest.part"; return 1; fi
	mv "$dest.part" "$dest"
}

# ---------------------------------------------------------------- base_tools
APT_PKGS=(rsync unzip zip curl ca-certificates git dpkg xz-utils perl fakeroot make
	libtinfo6 libuuid1 zlib1g libstdc++6)
done_base_tools() {
	local c libs
	for c in rsync unzip zip curl git dpkg-deb xz perl fakeroot; do command -v "$c" >/dev/null 2>&1 || return 1; done
	libs=$(ldconfig -p 2>/dev/null)
	for c in libtinfo.so.6 libuuid.so.1 libz.so.1 libicuuc.so; do grep -q "$c" <<<"$libs" || return 1; done
}
do_base_tools() {
	local sudo="" icu
	if [ "$(id -u)" != 0 ]; then
		if sudo -n true 2>/dev/null; then sudo="sudo -n"
		else
			: >"$NEEDS_ROOT_FILE"
			bad "base_tools needs root: rerun this step as root (wsl -d <distro> -u root)"
		fi
	fi
	export DEBIAN_FRONTEND=noninteractive
	$sudo apt-get update -q || bad "apt-get update failed"
	ev_progress base_tools 30
	icu=$(apt-cache pkgnames libicu 2>/dev/null | grep -E '^libicu[0-9]+$' | sort -V | tail -n1)
	[ -n "$icu" ] || bad "no libicu package found in apt (needed by .NET)"
	$sudo apt-get install -y -q --no-install-recommends "${APT_PKGS[@]}" "$icu" || bad "apt-get install failed"
	ev_progress base_tools 80
	# Optional: lets build-ios.sh resize the app icon (and rasterize Godot's default icon.svg);
	# builds still work without them.
	$sudo apt-get install -y -q --no-install-recommends imagemagick librsvg2-bin ||
		log "note: imagemagick/librsvg2-bin not installed; app icons may be skipped or unresized"
}

# ---------------------------------------------------------------- theos
done_theos() { [ -f "$THEOS_DIR/makefiles/common.mk" ]; }
do_theos() {
	if [ -d "$THEOS_DIR" ] && [ -n "$(ls -A "$THEOS_DIR" 2>/dev/null)" ]; then
		# Something (e.g. a toolchain or SDKs) is already there: clone beside it and merge.
		local tmp="$THEOS_DIR.clone-$$"
		git clone --recursive "$THEOS_GIT" "$tmp" || bad "git clone of Theos failed"
		cp -a "$tmp/." "$THEOS_DIR/" && rm -rf "$tmp" || bad "could not merge Theos into $THEOS_DIR"
	else
		git clone --recursive "$THEOS_GIT" "$THEOS_DIR" || bad "git clone of Theos failed"
	fi
}

# ---------------------------------------------------------------- toolchain
toolchain_bins_ok() {
	local b
	for b in "${TOOLCHAIN_BINS[@]}"; do [ -x "$TC_BIN/$b" ] || return 1; done
	"$TC_BIN/clang" --version >/dev/null 2>&1
}
swift_compat_ok() {
	local l
	for l in "${SWIFT_COMPAT_LIBS[@]}"; do [ -f "$SWIFT_COMPAT_DIR/$l" ] || return 1; done
	[ -f "$CLANG_RT_IOS" ]
}
done_toolchain() { toolchain_bins_ok && swift_compat_ok; }
do_toolchain() {
	done_theos || bad "Theos is not installed (run step theos first)"
	mkdir -p "$THEOS_DIR/toolchain"
	if ! toolchain_bins_ok; then
		local f="$GP_CACHE/iOSToolchain-x86_64.tar.xz"
		download "$TOOLCHAIN_URL" "$f" toolchain 0 40 || bad "toolchain download failed"
		log "extract iOS toolchain"
		tar -xJf "$f" -C "$THEOS_DIR/toolchain/" || bad "toolchain extraction failed"
		rm -f "$f"
		toolchain_bins_ok || bad "toolchain extracted but clang/ld/ldid/llvm-symbolizer are not usable"
	fi
	if ! swift_compat_ok; then
		local f="$GP_CACHE/swift-5.8-ubuntu20.04.tar.xz"
		download "$SWIFT_TOOLCHAIN_URL" "$f" toolchain 40 95 || bad "swift toolchain download failed"
		log "extract Swift compatibility libraries and compiler-rt"
		# The archive's root is linux/: extracting it whole would overwrite the clang-11 toolchain.
		local x="$GP_CACHE/swift-extract"
		rm -rf "$x" && mkdir -p "$x" "$SWIFT_COMPAT_DIR" "$(dirname "$CLANG_RT_IOS")"
		tar -xJf "$f" -C "$x" --wildcards 'linux/iphone/lib/swift/iphoneos/libswiftCompatibility*' \
			'linux/iphone/lib/clang/*/lib/darwin/libclang_rt.ios.a' ||
			bad "could not extract libswiftCompatibility*.a / libclang_rt.ios.a"
		mv "$x"/linux/iphone/lib/swift/iphoneos/libswiftCompatibility* "$SWIFT_COMPAT_DIR/"
		mv "$x"/linux/iphone/lib/clang/*/lib/darwin/libclang_rt.ios.a "$CLANG_RT_IOS"
		rm -rf "$x"
		rm -f "$f"
	fi
}

# ---------------------------------------------------------------- sdk_headers
done_sdk_headers() { sdk_ok "$SDK_HEADERS"; }
do_sdk_headers() {
	local url f="$GP_CACHE/iPhoneOS16.5.sdk.tar.xz"
	url=$(curl -fsSL "$THEOS_SDKS_API" 2>/dev/null | grep -o '"browser_download_url": *"[^"]*/iPhoneOS16\.5\.sdk\.tar\.xz"' | cut -d'"' -f4)
	[ -n "$url" ] || url=$SDK_HEADERS_FALLBACK_URL
	mkdir -p "$THEOS_DIR/sdks"
	download "$url" "$f" sdk_headers 0 90 || bad "iPhoneOS16.5 SDK download failed"
	tar -xJf "$f" -C "$THEOS_DIR/sdks" || bad "iPhoneOS16.5 SDK extraction failed"
	rm -f "$f"
}

# ---------------------------------------------------------------- sdk_link
done_sdk_link() { sdk_ok "$SDK_LINK"; }
do_sdk_link() {
	local f="$GP_CACHE/iPhoneOS26.5.sdk.zip"
	mkdir -p "$THEOS_DIR/sdks"
	download "$SDK_LINK_URL" "$f" sdk_link 0 90 || bad "iPhoneOS26.5 SDK download failed"
	unzip -q -o "$f" -d "$THEOS_DIR/sdks" -x '__MACOSX/*' || bad "iPhoneOS26.5 SDK extraction failed"
	rm -f "$f"
}

# ---------------------------------------------------------------- dotnet
done_dotnet() {
	[ -x "$DOTNET_DIR/dotnet" ] && DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 "$DOTNET_DIR/dotnet" --list-sdks 2>/dev/null | grep -q '^9\.'
}
do_dotnet() {
	local f="$GP_CACHE/dotnet-install.sh"
	mkdir -p "$GP_CACHE"
	curl -fsSL --retry 3 -o "$f" "$DOTNET_INSTALL_URL" || bad "could not download dotnet-install.sh"
	ev_progress dotnet 10
	bash "$f" --channel 9.0 --install-dir "$DOTNET_DIR" --no-path || bad "dotnet-install.sh failed"
}

# ---------------------------------------------------------------- wrappers
done_wrappers() {
	[ -x "$IOS_CLANG" ] && "$IOS_CLANG" --version >/dev/null 2>&1 && sdk_ok "$FAKEXCODE_SDK"
}
do_wrappers() {
	toolchain_bins_ok || bad "toolchain is not installed (run step toolchain first)"
	sdk_ok "$SDK_HEADERS" || bad "iPhoneOS16.5 SDK is not installed (run step sdk_headers first)"
	mkdir -p "$(dirname "$IOS_CLANG")" "$(dirname "$FAKEXCODE_SDK")"
	ios_clang_body >"$IOS_CLANG" && chmod 755 "$IOS_CLANG"
	ln -sfn "$SDK_HEADERS" "$FAKEXCODE_SDK"
	ensure_xdg_runtime_dir
}

# ---------------------------------------------------------------- godot_templates
done_godot_templates() { find_template_dir "$GODOT_VERSION" >/dev/null; }
do_godot_templates() {
	local tag dest tmp tpz want got
	tag=$(godot_ver_tag "$GODOT_VERSION")
	dest=$(template_dir_new "$GODOT_VERSION")
	tpz=$TEMPLATES_TPZ
	if [ -z "$tpz" ]; then
		tpz="$GP_CACHE/Godot_v${tag}_mono_export_templates.tpz"
		download "https://github.com/godotengine/godot-builds/releases/download/$tag/Godot_v${tag}_mono_export_templates.tpz" \
			"$tpz" godot_templates 0 85 || bad "export template download failed for Godot $tag"
	fi
	want=$(expected_template_version "$GODOT_VERSION")
	got=$(unzip -p "$tpz" templates/version.txt 2>/dev/null | tr -d '\r\n')
	[ -n "$got" ] || bad "$tpz is not a readable export template archive (truncated download?)"
	[ "$got" = "$want" ] || bad "$tpz holds templates '$got', expected '$want' (the .NET/mono templates of Godot $GODOT_VERSION)"
	tmp="$dest.extract-$$"
	rm -rf "$tmp" && mkdir -p "$tmp/ios"
	unzip -q -o "$tpz" templates/ios.zip -d "$tmp" || bad "templates/ios.zip missing from $tpz"
	ev_progress godot_templates 90
	unzip -q -o "$tmp/templates/ios.zip" -d "$tmp/ios" -x '*visionos*' || bad "could not extract ios.zip"
	template_ok "$tmp/ios" || bad "ios.zip does not contain libgodot.ios.release.xcframework"
	rm -rf "$dest" && mv "$tmp/ios" "$dest" && rm -rf "$tmp"
	[ -n "$TEMPLATES_TPZ" ] || rm -f "$tpz"
	log "templates extracted to $dest"
}

# ---------------------------------------------------------------- runner
run_step() {
	local id=$1 rc msg
	if [ "$(id -u)" = 0 ] && [ "$id" != base_tools ]; then
		ev_stage "$id" fail "must run as the normal distro user, not root"
		ev_error "step $id must run as the normal distro user, not root"
		return 1
	fi
	if [ "$id" = godot_templates ] && [ -z "$GODOT_VERSION" ]; then
		ev_stage "$id" fail "--godot-version is required"
		ev_error "step godot_templates needs --godot-version"
		return 1
	fi
	if "done_$id"; then
		ev_stage "$id" skip "already satisfied"
		return 0
	fi
	ev_stage "$id" start
	: >"$ERR_FILE"
	(set -e; "do_$id")
	rc=$?
	if [ $rc -eq 0 ] && ! "done_$id"; then
		printf 'step %s finished but its check still fails' "$id" >"$ERR_FILE"
		rc=1
	fi
	if [ $rc -ne 0 ]; then
		msg=$(cat "$ERR_FILE")
		[ -n "$msg" ] || msg="step $id failed (rc=$rc)"
		ev_stage "$id" fail "$msg"
		if [ -e "$NEEDS_ROOT_FILE" ]; then
			emit "{\"type\":\"error\",\"message\":$(json_str "$msg"),\"needsRoot\":true}"
		else
			ev_error "$msg"
		fi
		return 1
	fi
	ev_progress "$id" 100
	ev_stage "$id" done
}

if [ "$STEP" = all ]; then
	for s in "${STEPS[@]}"; do
		if [ "$s" = godot_templates ] && [ -z "$GODOT_VERSION" ]; then
			ev_stage godot_templates skip "no --godot-version given"
			continue
		fi
		run_step "$s" || exit 1
	done
else
	run_step "$STEP" || exit 1
fi
exit 0
