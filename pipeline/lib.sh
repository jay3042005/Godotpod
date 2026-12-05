# Shared paths and the @@ event protocol for the GodotPod pipeline scripts (sourced, not run).
# Machine events: one line "@@" + compact JSON. Everything else is human log.

GP_HOME="$HOME/.godotpod"
GP_CACHE="$GP_HOME/cache"
THEOS_DIR="${THEOS:-$HOME/theos}"
TC_BIN="$THEOS_DIR/toolchain/linux/iphone/bin"
SWIFT_COMPAT_DIR="$THEOS_DIR/toolchain/swift-5.8/iphone/lib/swift/iphoneos"
# compiler-rt for iOS (___isPlatformVersionAtLeast for @available); the clang-11 toolchain lacks it.
CLANG_RT_IOS="$THEOS_DIR/toolchain/swift-5.8/iphone/lib/clang/13.0.0/lib/darwin/libclang_rt.ios.a"
SDK_HEADERS="$THEOS_DIR/sdks/iPhoneOS16.5.sdk"
SDK_LINK="$THEOS_DIR/sdks/iPhoneOS26.5.sdk"
DOTNET_DIR="$HOME/.dotnet"
IOS_CLANG="$HOME/bin/ios-clang"
FAKEXCODE="$HOME/fakexcode"
FAKEXCODE_SDK="$FAKEXCODE/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS.sdk"
GP_XDG_RUNTIME_DIR="/tmp/godotpod-xdg-$(id -u)"
LEGACY_TEMPLATES="$HOME/godot-ios/tpl"

# Toolchain pieces the build cannot work without; doctor and setup share these lists.
TOOLCHAIN_BINS=(clang ld ldid llvm-symbolizer)
SWIFT_COMPAT_LIBS=(libswiftCompatibility56.a libswiftCompatibilityConcurrency.a)

json_str() {
	local s=$1
	s=${s//\\/\\\\}
	s=${s//\"/\\\"}
	s=${s//$'\n'/\\n}
	s=${s//$'\r'/\\r}
	s=${s//$'\t'/\\t}
	printf '"%s"' "$s"
}

# json_opt VALUE -> JSON null when empty, else a JSON string
json_opt() {
	if [ -z "$1" ]; then printf null; else json_str "$1"; fi
}

emit() { printf '@@%s\n' "$1"; }

ev_stage() { # id status [detail]
	local detail=""
	[ $# -ge 3 ] && detail=",\"detail\":$(json_str "$3")"
	emit "{\"type\":\"stage\",\"id\":$(json_str "$1"),\"status\":$(json_str "$2")$detail}"
}

ev_progress() { emit "{\"type\":\"progress\",\"id\":$(json_str "$1"),\"pct\":$2}"; }

ev_error() { emit "{\"type\":\"error\",\"message\":$(json_str "$1")}"; }

log() { printf '%s\n' "$*"; }

die() {
	ev_error "$1"
	printf 'error: %s\n' "$1" >&2
	exit 1
}

# "4.7.2" / "4.7.2-stable" -> "4.7.2"; "4.6-rc1" stays.
godot_ver_norm() { local v=${1%-stable}; printf '%s' "$v"; }

# Release tag on github.com/godotengine/godot-builds.
godot_ver_tag() {
	local v; v=$(godot_ver_norm "$1")
	case $v in *-*) printf '%s' "$v" ;; *) printf '%s-stable' "$v" ;; esac
}

template_dir_new() { printf '%s/templates/%s/ios' "$GP_HOME" "$(godot_ver_norm "$1")"; }

template_ok() { [ -f "$1/libgodot.ios.release.xcframework/ios-arm64/libgodot.a" ]; }

# "4.7.2" -> "4.7.2.stable.mono", the form of templates/version.txt and of the string inside libgodot.a.
expected_template_version() { local t; t=$(godot_ver_tag "$1"); printf '%s.mono' "${t//-/.}"; }

# Version string compiled into a template's libgodot.a, e.g. 4.7.2.stable.mono.
template_version() {
	LC_ALL=C grep -a -o -m1 -E '[0-9]+\.[0-9]+(\.[0-9]+)?\.(stable|rc[0-9]*|beta[0-9]*|dev[0-9]*)\.mono' \
		"$1/libgodot.ios.release.xcframework/ios-arm64/libgodot.a" | head -n1
}

# Extracted iOS template for a Godot version: the GodotPod location wins over the legacy
# ~/godot-ios/tpl, which is only used when its libgodot.a carries the requested version.
# Prints the directory; returns 1 when none exists.
find_template_dir() {
	local d; d=$(template_dir_new "$1")
	if template_ok "$d"; then printf '%s' "$d"; return 0; fi
	if template_ok "$LEGACY_TEMPLATES" && [ "$(template_version "$LEGACY_TEMPLATES")" = "$(expected_template_version "$1")" ]; then
		printf '%s' "$LEGACY_TEMPLATES"; return 0
	fi
	return 1
}

sdk_ok() { [ -f "$1/SDKSettings.plist" ] && [ -d "$1/usr/include" ]; }

ensure_xdg_runtime_dir() {
	mkdir -p "$GP_XDG_RUNTIME_DIR" && chmod 700 "$GP_XDG_RUNTIME_DIR"
	export XDG_RUNTIME_DIR="$GP_XDG_RUNTIME_DIR"
}

ios_clang_body() {
	printf '#!/bin/sh\nT=%s\nexec "$T/clang" -fuse-ld="$T/ld" "$@"\n' "$TC_BIN"
}
