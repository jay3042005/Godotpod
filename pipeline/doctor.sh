#!/bin/bash
# Check that this WSL distro can build Godot C# games for iOS.
# Usage: doctor.sh --godot-version 4.7.2
# One @@{"type":"check",...} event per check, in contract order. Exit 0 when every check passes, 1 otherwise.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"

GODOT_VERSION=""
while [ $# -gt 0 ]; do
	case $1 in
		--godot-version) GODOT_VERSION=$2; shift 2 ;;
		*) die "unknown argument: $1" ;;
	esac
done
[ -n "$GODOT_VERSION" ] || die "--godot-version is required"

FAILED=0
check() { # id ok(0/1) detail
	local ok=true fix=null
	if [ "$2" != 0 ]; then ok=false fix=$(json_str "$1") FAILED=1; fi
	log "[$([ "$ok" = true ] && echo ' ok ' || echo FAIL)] $1: $3"
	emit "{\"type\":\"check\",\"id\":$(json_str "$1"),\"ok\":$ok,\"detail\":$(json_str "$3"),\"fix\":$fix}"
}

first_line() { "$@" 2>&1 | head -n1; }

# base_tools: host commands plus the shared libraries the toolchain and .NET load.
missing=()
for c in rsync unzip zip curl git dpkg-deb xz perl fakeroot; do
	command -v "$c" >/dev/null 2>&1 || missing+=("$c")
done
libs=$(ldconfig -p 2>/dev/null)
for l in libtinfo.so.6 libuuid.so.1 libz.so.1 libicuuc.so; do
	grep -q "$l" <<<"$libs" || missing+=("$l")
done
if [ ${#missing[@]} -eq 0 ]; then
	check base_tools 0 "$(rsync --version | head -n1 | awk '{print "rsync " $3}'), $(git --version | awk '{print "git " $3}'), $(curl --version | head -n1 | awk '{print "curl " $2}')"
else
	check base_tools 1 "missing: ${missing[*]}"
fi

# theos
if [ -f "$THEOS_DIR/makefiles/common.mk" ]; then
	rev=$(git -C "$THEOS_DIR" log -1 --format='%h %cs' 2>/dev/null || echo "not a git checkout")
	check theos 0 "$THEOS_DIR ($rev)"
else
	check theos 1 "Theos not found at $THEOS_DIR"
fi

# toolchain
missing=()
for b in "${TOOLCHAIN_BINS[@]}"; do [ -x "$TC_BIN/$b" ] || missing+=("$b"); done
for l in "${SWIFT_COMPAT_LIBS[@]}"; do [ -f "$SWIFT_COMPAT_DIR/$l" ] || missing+=("swift-5.8/$l"); done
[ -f "$CLANG_RT_IOS" ] || missing+=("swift-5.8/libclang_rt.ios.a")
if [ ${#missing[@]} -gt 0 ]; then
	check toolchain 1 "missing in $THEOS_DIR/toolchain: ${missing[*]}"
elif ! clang_v=$("$TC_BIN/clang" --version 2>&1 | head -n1) || [ -z "$clang_v" ]; then
	check toolchain 1 "clang does not run: $(first_line "$TC_BIN/clang" --version)"
else
	ld_v=$("$TC_BIN/ld" -v 2>&1 | head -n1 | sed 's/.*PROJECT://')
	check toolchain 0 "${clang_v%% (*}, $ld_v, ldid, llvm-symbolizer, swift compat libs"
fi

# sdk_headers / sdk_link
sdk_detail() { grep -o '"DisplayName":"[^"]*"' "$1/SDKSettings.json" 2>/dev/null | head -n1 | cut -d'"' -f4; }
if sdk_ok "$SDK_HEADERS"; then check sdk_headers 0 "$(basename "$SDK_HEADERS") ($(sdk_detail "$SDK_HEADERS"))"
else check sdk_headers 1 "missing $SDK_HEADERS"; fi
if sdk_ok "$SDK_LINK"; then check sdk_link 0 "$(basename "$SDK_LINK") ($(sdk_detail "$SDK_LINK"))"
else check sdk_link 1 "missing $SDK_LINK"; fi

# dotnet
if [ -x "$DOTNET_DIR/dotnet" ]; then
	sdks=$(DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 "$DOTNET_DIR/dotnet" --list-sdks 2>/dev/null | awk '{print $1}' | grep '^9\.' | tr '\n' ' ')
	if [ -n "$sdks" ]; then check dotnet 0 ".NET SDK ${sdks% }"
	else check dotnet 1 "no .NET 9 SDK in $DOTNET_DIR"; fi
else
	check dotnet 1 "no dotnet at $DOTNET_DIR"
fi

# wrappers
problems=()
if [ ! -x "$IOS_CLANG" ]; then problems+=("no $IOS_CLANG")
elif ! "$IOS_CLANG" --version >/dev/null 2>&1; then problems+=("$IOS_CLANG does not run"); fi
sdk_ok "$FAKEXCODE_SDK" || problems+=("$FAKEXCODE_SDK does not point at an SDK")
if [ ${#problems[@]} -eq 0 ]; then check wrappers 0 "ios-clang, fakexcode -> $(readlink -f "$FAKEXCODE_SDK")"
else check wrappers 1 "$(IFS=';'; echo "${problems[*]}")"; fi

# godot_templates
if tpl=$(find_template_dir "$GODOT_VERSION"); then
	if [ "$tpl" = "$LEGACY_TEMPLATES" ]; then
		check godot_templates 0 "$tpl (legacy location, $(template_version "$tpl"))"
	else
		check godot_templates 0 "$tpl"
	fi
else
	check godot_templates 1 "no iOS template for Godot $GODOT_VERSION in $(template_dir_new "$GODOT_VERSION")"
fi

exit $FAILED
