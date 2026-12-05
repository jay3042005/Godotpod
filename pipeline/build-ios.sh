#!/bin/bash
# Build a Godot 4 project for iOS without macOS/Xcode. C# (.NET) projects and GDScript-only projects.
#   C#   -> NativeAOT ios-arm64 library (.NET 9 ILCompiler with Theos clang/ld64, iPhoneOS16.5 headers),
#           shipped as <name>.app/Frameworks/<name>.framework/<name> (where Godot's dlopen looks for it).
#           Skipped for projects without a .csproj: the .NET template runs them without loading .NET.
#   app  -> libgodot.a from the official iOS export template, linked with Theos ld64 against iPhoneOS26.5
#   pack -> the .pck exported by Godot (--export-pack) on the host
# Profiles: jailbreak (default) signs the private entitlements an uncontained jailbreak app needs and can
# output a rootless .deb (/var/jb/Applications) and/or an .ipa; sideload signs only public entitlements
# for free-Apple-ID re-signing (plumesign) and outputs an .ipa only.
#
# build-ios.sh --project <dir> --pck <file> --out <dir> --name <assembly> --display-name <str>
#   --bundle-id <id> --version <x.y.z> --build <n> --godot-version 4.7.2 --formats deb,ipa
#   [--icon <png>] [--render-method mobile] [--render-driver metal] [--skip-aot] [--debug-log] [--in-place]
#   [--profile jailbreak|sideload]
#   --in-place: build from the project directory itself instead of an rsync'd copy in the WSL work dir
#              (no sync step; slower on /mnt/c, and the C# restore/obj output lands in <project>/.godot).
set -Eeuo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
shopt -u patsub_replacement 2>/dev/null || true # keep '&' literal in ${var//pat/rep}

PROJECT="" PCK="" OUT="" NAME="" DISPLAY_NAME="" BUNDLE_ID="" VERSION="1.0" BUILD_NUM=""
GODOT_VERSION="" FORMATS="deb,ipa" ICON="" RENDER_METHOD=mobile RENDER_DRIVER=metal SKIP_AOT=0 DEBUG_LOG=0 IN_PLACE=0
PROFILE=jailbreak
while [ $# -gt 0 ]; do
	case $1 in
		--project) PROJECT=$2; shift 2 ;;
		--pck) PCK=$2; shift 2 ;;
		--out) OUT=$2; shift 2 ;;
		--name) NAME=$2; shift 2 ;;
		--display-name) DISPLAY_NAME=$2; shift 2 ;;
		--bundle-id) BUNDLE_ID=$2; shift 2 ;;
		--version) VERSION=$2; shift 2 ;;
		--build) BUILD_NUM=$2; shift 2 ;;
		--godot-version) GODOT_VERSION=$2; shift 2 ;;
		--formats) FORMATS=$2; shift 2 ;;
		--icon) ICON=$2; shift 2 ;;
		--render-method) RENDER_METHOD=$2; shift 2 ;;
		--render-driver) RENDER_DRIVER=$2; shift 2 ;;
		--skip-aot) SKIP_AOT=1; shift ;;
		--debug-log) DEBUG_LOG=1; shift ;;
		--in-place) IN_PLACE=1; shift ;;
		--profile) PROFILE=$2; shift 2 ;;
		*) die "unknown argument: $1" ;;
	esac
done

for req in PROJECT PCK NAME BUNDLE_ID GODOT_VERSION; do
	[ -n "${!req}" ] || die "missing --$(tr '[:upper:]_' '[:lower:]-' <<<"$req")"
done
PROJECT=${PROJECT%/}
[ -f "$PROJECT/project.godot" ] || die "no project.godot in $PROJECT"
[ -f "$PCK" ] || die "missing $PCK (export it with Godot --export-pack first)"
[[ $NAME =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || die "--name must be a plain file name: $NAME"
[[ $BUNDLE_ID =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]] || die "--bundle-id is not a reverse-DNS id: $BUNDLE_ID"
[[ $VERSION =~ ^[0-9][0-9A-Za-z.+~]*$ ]] || die "--version must start with a digit: $VERSION"
[ -n "$DISPLAY_NAME" ] || DISPLAY_NAME=$NAME
[ -n "$BUILD_NUM" ] || BUILD_NUM=$(date +%y%m%d%H%M)
[[ $BUILD_NUM =~ ^[0-9][0-9.]*$ ]] || die "--build must be numeric: $BUILD_NUM"
[ -z "$ICON" ] || [ -f "$ICON" ] || die "--icon: no such file $ICON"
case $RENDER_METHOD in forward_plus|mobile|gl_compatibility) ;; *) die "--render-method must be forward_plus, mobile or gl_compatibility" ;; esac
case $RENDER_DRIVER in metal|vulkan|opengl3) ;; *) die "--render-driver must be metal, vulkan or opengl3" ;; esac
WANT_DEB=0 WANT_IPA=0
IFS=, read -ra fmts <<<"$FORMATS"
for f in "${fmts[@]}"; do
	case $f in deb) WANT_DEB=1 ;; ipa) WANT_IPA=1 ;; *) die "unknown format '$f' (use deb, ipa)" ;; esac
done
[ $((WANT_DEB + WANT_IPA)) -gt 0 ] || die "--formats is empty"
case $PROFILE in
	jailbreak) ;;
	sideload) [ $WANT_DEB = 0 ] || die "--profile sideload builds an .ipa for free Apple ID signing; drop deb from --formats (debs are for jailbroken devices)" ;;
	*) die "--profile must be jailbreak or sideload" ;;
esac
# Framework bundle ids allow only letters, digits, '-' and '.'. Replace assembly underscores
# with letters so even names beginning with '_' produce a valid bundle-id component.
FW_NAME=${NAME//_/x}
FW_BUNDLE_ID="$BUNDLE_ID.${FW_NAME}-aot"
[[ $FW_BUNDLE_ID =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]] || die "cannot make a valid framework bundle id from --name $NAME"
[ -n "$OUT" ] || OUT="$GP_HOME/out/$BUNDLE_ID"
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
# A project is C# when it has a .csproj at its root (what Godot itself requires to build C#).
CSHARP=0
compgen -G "$PROJECT/*.csproj" >/dev/null && CSHARP=1

# Toolchain prerequisites (doctor.sh reports the same things with setup step ids).
for b in "${TOOLCHAIN_BINS[@]}" install_name_tool; do [ -x "$TC_BIN/$b" ] || die "toolchain missing $TC_BIN/$b (setup step: toolchain)"; done
sdk_ok "$SDK_HEADERS" || die "missing $SDK_HEADERS (setup step: sdk_headers)"
for l in "${SWIFT_COMPAT_LIBS[@]}"; do [ -f "$SWIFT_COMPAT_DIR/$l" ] || die "toolchain missing $SWIFT_COMPAT_DIR/$l (setup step: toolchain)"; done
[ -f "$CLANG_RT_IOS" ] || die "toolchain missing $CLANG_RT_IOS (setup step: toolchain)"
sdk_ok "$SDK_LINK" || die "missing $SDK_LINK (setup step: sdk_link)"
TPL=$(find_template_dir "$GODOT_VERSION") || die "no iOS export template for Godot $GODOT_VERSION (setup step: godot_templates)"
if [ $CSHARP = 1 ] && [ $SKIP_AOT = 0 ]; then
	[ -x "$DOTNET_DIR/dotnet" ] || die "missing $DOTNET_DIR/dotnet (setup step: dotnet)"
	[ -x "$IOS_CLANG" ] && sdk_ok "$FAKEXCODE_SDK" || die "missing ios-clang/fakexcode wrappers (setup step: wrappers)"
fi

WORK="$GP_HOME/work/$BUNDLE_ID"
PROJ="$WORK/project"
# GDScript projects only need project.godot from the source: the scripts are already in the .pck.
[ $IN_PLACE = 0 ] && [ $CSHARP = 1 ] || PROJ=$PROJECT
AOT="$WORK/aot"
OBJ="$WORK/obj"
APP="$WORK/app/$NAME.app"
mkdir -p "$WORK"

CURRENT_STAGE=""
on_err() {
	local rc=$? line=$1
	trap - ERR
	[ -z "$CURRENT_STAGE" ] || ev_stage "$CURRENT_STAGE" fail "exit $rc at build-ios.sh:$line"
	ev_error "build failed in stage ${CURRENT_STAGE:-setup} (exit $rc at build-ios.sh:$line)"
	exit "$rc"
}
trap 'on_err $LINENO' ERR
fail() {
	trap - ERR
	[ -z "$CURRENT_STAGE" ] || ev_stage "$CURRENT_STAGE" fail "$1"
	die "$1"
}
stage() { CURRENT_STAGE=$1; log "== $1"; ev_stage "$1" start; }
stage_done() { ev_stage "$CURRENT_STAGE" done "$@"; CURRENT_STAGE=""; }

xml_escape() { local s=${1//&/&amp;}; s=${s//</&lt;}; s=${s//>/&gt;}; printf '%s' "$s"; }

log "GodotPod build ($PROFILE): $DISPLAY_NAME ($BUNDLE_ID) $VERSION ($BUILD_NUM), Godot $GODOT_VERSION, $([ $CSHARP = 1 ] && echo C# || echo GDScript), template $TPL"

# ------------------------------------------------------------------ sync
if [ $CSHARP = 0 ]; then
	ev_stage sync skip "GDScript project: nothing to compile, scripts are in the .pck"
elif [ $IN_PLACE = 1 ]; then
	ev_stage sync skip "building in place from $PROJECT"
else
	stage sync
	excludes=(--exclude /.godot --exclude /build --exclude /.git --exclude /.vs --exclude /.vscode --exclude /.idea
		--exclude /.agents --exclude /.claude --exclude /.codex --exclude /.opencode --exclude /.omp)
	case $OUT/ in "$PROJECT"/*) rel=${OUT#"$PROJECT"}; excludes+=(--exclude "$rel") ;; esac
	rsync -a --delete "${excludes[@]}" "$PROJECT/" "$PROJ/"
	stage_done
fi

# ------------------------------------------------------------------ aot
if [ $CSHARP = 0 ]; then
	ev_stage aot skip "GDScript project (no .csproj)"
else # ------------------------------------------------- C# only, through the end of the aot stage
if [ -f "$PROJ/$NAME.csproj" ]; then CSPROJ="$NAME.csproj"
else
	mapfile -t projs < <(cd "$PROJ" && ls -1 ./*.csproj 2>/dev/null)
	[ ${#projs[@]} -eq 1 ] || fail "expected $NAME.csproj (or exactly one .csproj) in $PROJECT; this does not look like a C# project"
	CSPROJ=${projs[0]#./}
fi
sdk_ver=$(grep -o 'Godot\.NET\.Sdk/[^"]*' "$PROJ/$CSPROJ" | head -n1 | cut -d/ -f2 || true)
if [ -n "$sdk_ver" ] && [ "$sdk_ver" != "$(godot_ver_norm "$GODOT_VERSION")" ]; then
	log "warning: $CSPROJ uses Godot.NET.Sdk/$sdk_ver but the template is Godot $GODOT_VERSION"
fi

if [ $SKIP_AOT = 1 ]; then
	[ -f "$AOT/$NAME.dylib" ] || fail "--skip-aot: no previous $AOT/$NAME.dylib; build once without --skip-aot"
	ev_stage aot skip "reusing $AOT/$NAME.dylib"
else
	stage aot
	ensure_xdg_runtime_dir
	export DOTNET_ROOT="$DOTNET_DIR" PATH="$DOTNET_DIR:$PATH" DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
	# rsync keeps source mtimes, so MSBuild can consider a stale (even empty) assembly current.
	# In place, only the ExportRelease outputs are ours; the editor's Debug outputs stay untouched.
	if [ $IN_PLACE = 1 ]; then
		rm -rf "$AOT" "$PROJ/.godot/mono/temp/bin/ExportRelease" "$PROJ/.godot/mono/temp/obj/ExportRelease"
	else
		rm -rf "$AOT" "$PROJ/.godot/mono/temp"
	fi
	# A project NuGet.Config written on another machine may list local feeds that don't exist here
	# (e.g. Godot's Linux /usr/lib/godot-mono/.../nupkgs); NuGet fails the restore on those (NU1301).
	# Restore from a copy without them; the user's file is never modified.
	restore_cfg=()
	nuget_cfg=$(find "$PROJ" -maxdepth 1 -iname nuget.config -print -quit)
	if [ -n "$nuget_cfg" ]; then
		mkdir -p "$WORK"
		in_sources=0
		while IFS= read -r line || [ -n "$line" ]; do
			case "$line" in *"<packageSources"*) in_sources=1 ;; esac
			if [ $in_sources = 1 ] && [[ $line =~ \<add[[:space:]].*value=\"([^\"]*)\" ]]; then
				src=${BASH_REMATCH[1]}
				case "$src" in
				http://* | https://*) ;;
				*)
					[[ $src = /* ]] || src="$PROJ/${src//\\//}"
					if [ ! -d "$src" ]; then
						log "warning: ignoring missing NuGet source ${BASH_REMATCH[1]} from $(basename "$nuget_cfg")" >&2
						continue
					fi
					;;
				esac
			fi
			case "$line" in *"</packageSources>"*) in_sources=0 ;; esac
			printf '%s\n' "$line"
		done <"$nuget_cfg" >"$WORK/NuGet.Config"
		restore_cfg=(-p:RestoreConfigFile="$WORK/NuGet.Config")
	fi
	# net8's ILCompiler links iOS like generic Unix: it passes --sysroot=<SysRoot> (ld64 rejects it) and no
	# --target, so the Linux-default Theos clang drives an ELF link. net9+ passes --target=arm64-apple-ios*
	# and -isysroot itself. This wrapper normalises both cases.
	mkdir -p "$WORK"
	cat >"$WORK/ios-cc" <<EOF
#!/bin/sh
target=--target=arm64-apple-ios12.0
for a do
	shift
	case "\$a" in
	--sysroot=*) continue ;;
	--target=* | -target) target= ;;
	esac
	set -- "\$@" "\$a"
done
exec "$IOS_CLANG" \$target "\$@" "$CLANG_RT_IOS"
EOF
	chmod +x "$WORK/ios-cc"
	(cd "$PROJ" && dotnet publish "$CSPROJ" -c ExportRelease -r ios-arm64 -p:PublishAot=true \
		-p:XCodePath="$FAKEXCODE/" -p:Xcrun=/bin/true -p:SysRoot="$SDK_HEADERS" \
		-p:CppCompilerAndLinker="$WORK/ios-cc" -p:StripSymbols=false "${restore_cfg[@]}" \
		-p:UseLdClassicXCodeLinker=false -o "$AOT" -v:q -nologo -clp:ErrorsOnly \
		-flp:"logfile=$WORK/aot.log;verbosity=normal") || {
		# MSB3073 only says the native link failed; the clang/ld64 reason is in the normal-verbosity log.
		grep -E '^\s*(ld|clang[-0-9]*): |Undefined symbols|referenced from' "$WORK/aot.log" |
			grep -v 'ld: warning' | sed 's/^[[:space:]]*/[link] /' | sort -u | head -n 40
		fail "dotnet publish (NativeAOT) failed (full log: $WORK/aot.log)"
	}
	DLL="$PROJ/.godot/mono/temp/bin/ExportRelease/ios-arm64/$NAME.dll"
	[ -f "$DLL" ] || fail "no $DLL; is the assembly name '$NAME'?"
	[ "$(stat -c%s "$DLL")" -gt 100000 ] || fail "C# assembly $DLL is suspiciously small (<100 KB); scripts missing?"
	[ -f "$AOT/$NAME.dylib" ] || fail "NativeAOT produced no $NAME.dylib"
	stage_done "$(stat -c%s "$AOT/$NAME.dylib") bytes"
fi
fi # C# only

# ------------------------------------------------------------------ link
stage link
mkdir -p "$OBJ"
"$TC_BIN/clang" -target arm64-apple-ios15.0 -isysroot "$SDK_HEADERS" -fobjc-arc -O2 \
	-c "$HERE/templates/glue.mm" -o "$OBJ/glue.o" || fail "compiling glue.mm failed"
libs=("$TPL/libgodot.ios.release.xcframework/ios-arm64/libgodot.a")
for opt in libgodot_camera.ios.release.xcframework/ios-arm64/libgodot_camera.a MoltenVK.xcframework/ios-arm64/libMoltenVK.a; do
	[ ! -f "$TPL/$opt" ] || libs+=("$TPL/$opt")
done
swift_dirs=(-L"$SDK_LINK/usr/lib/swift" -L"$SWIFT_COMPAT_DIR")
rm -f "$OBJ/$NAME"
if ! "$TC_BIN/clang" -target arm64-apple-ios15.0 -isysroot "$SDK_LINK" -fuse-ld="$TC_BIN/ld" -o "$OBJ/$NAME" \
	"$OBJ/glue.o" "${libs[@]}" -lc++ "${swift_dirs[@]}" \
	-Wl,-rpath,/usr/lib/swift -Wl,-rpath,@executable_path -Wl,-rpath,@executable_path/Frameworks -Wl,-dead_strip >"$OBJ/link.log" 2>&1; then
	grep -vE '^ld: warning: ' "$OBJ/link.log" | tail -n 40
	fail "linking $NAME failed (log: $OBJ/link.log)"
fi
grep -vE '^ld: warning: (object file|could not create compact|Could not find or use auto-linked)' "$OBJ/link.log" || true
# Unsigned copies next to the linked executable, for symbolication (code addresses match the signed app).
# The library is loaded as a framework, so it gets the matching install name.
if [ $CSHARP = 1 ]; then
	cp "$AOT/$NAME.dylib" "$OBJ/$NAME.dylib"
	"$TC_BIN/install_name_tool" -id "@rpath/$NAME.framework/$NAME" "$OBJ/$NAME.dylib" || fail "install_name_tool failed on $NAME.dylib"
fi
stage_done "$(stat -c%s "$OBJ/$NAME") bytes"

# ------------------------------------------------------------------ assemble
stage assemble
rm -rf "$WORK/app" && mkdir -p "$APP"
cp "$OBJ/$NAME" "$APP/$NAME"
if [ $CSHARP = 1 ]; then
	FW="$APP/Frameworks/$NAME.framework"
	mkdir -p "$FW"
	cp "$OBJ/$NAME.dylib" "$FW/$NAME"
	fwplist=$(<"$HERE/templates/Framework-Info.plist.in")
	fwplist=${fwplist//@NAME@/$NAME}
	fwplist=${fwplist//@FW_BUNDLE_ID@/$FW_BUNDLE_ID}
	fwplist=${fwplist//@VERSION@/$VERSION}
	fwplist=${fwplist//@BUILD@/$BUILD_NUM}
	printf '%s\n' "$fwplist" >"$FW/Info.plist"
fi
cp "$PCK" "$APP/$NAME.pck"
# NativeAOT on iOS loads ICU from [NSBundle mainBundle] icudt.dat at the first culture lookup and
# crashes (strdup(NULL) in GlobalizationNative_GetICUDataPathFallback) if it is missing.
for dat in "$AOT"/*.dat; do [ ! -f "$dat" ] || cp "$dat" "$APP/"; done
[ ! -f "$TPL/PrivacyInfo.xcprivacy" ] || cp "$TPL/PrivacyInfo.xcprivacy" "$APP/"

# The icon is cosmetic: any problem with it is a warning and the app keeps iOS's placeholder icon.
icon_src=""
if [ -n "$ICON" ]; then
	resizer=""
	if command -v magick >/dev/null 2>&1; then resizer=magick
	elif command -v convert >/dev/null 2>&1; then resizer=convert; fi
	case "${ICON,,}" in
	*.svg)
		# Godot projects default to icon.svg. ImageMagick reads SVG only through a delegate (rsvg-convert),
		# so rasterize it ourselves: librsvg first, then ImageMagick's built-in MSVG renderer.
		mkdir -p "$WORK"
		icon_src="$WORK/icon-1024.png"
		rm -f "$icon_src"
		if command -v rsvg-convert >/dev/null 2>&1; then
			rsvg-convert -w 1024 -h 1024 -o "$icon_src" "$ICON" 2>/dev/null || rm -f "$icon_src"
		fi
		if [ ! -s "$icon_src" ] && [ -n "$resizer" ]; then
			"$resizer" -background none -density 384 "MSVG:$ICON" -resize '1024x1024!' "PNG32:$icon_src" 2>/dev/null ||
				rm -f "$icon_src"
		fi
		if [ ! -s "$icon_src" ]; then
			log "warning: could not rasterize $ICON (setup step base_tools installs librsvg2-bin); building without an app icon" >&2
			icon_src=""
		fi
		;;
	*) icon_src=$ICON ;;
	esac
	[ -n "$resizer" ] || [ -z "$icon_src" ] ||
		log "note: no ImageMagick in this distro; copying the icon unresized for every size"
fi
if [ -n "$icon_src" ]; then
	for spec in AppIcon60x60@2x:120 AppIcon60x60@3x:180 AppIcon76x76@2x:152 AppIcon83.5x83.5@2x:167; do
		file=${spec%%:*} px=${spec##*:}
		if [ -z "$resizer" ]; then
			cp "$icon_src" "$APP/$file.png"
		elif ! "$resizer" "$icon_src" -resize "${px}x${px}!" "PNG32:$APP/$file.png"; then
			log "warning: resizing $ICON failed; building without an app icon" >&2
			rm -f "$APP"/AppIcon*.png
			break
		fi
	done
fi

# Godot's iOS exporter mapping of display/window/handheld/orientation.
orientation=$(sed -n 's/^window\/handheld\/orientation=//p' "$PROJ/project.godot" | tr -d '"\r' | head -n1)
case ${orientation:-0} in
	0) orients=(LandscapeLeft) ;;
	1) orients=(Portrait) ;;
	2) orients=(LandscapeRight) ;;
	3) orients=(PortraitUpsideDown) ;;
	4) orients=(LandscapeLeft LandscapeRight) ;;
	5) orients=(Portrait PortraitUpsideDown) ;;
	*) orients=(LandscapeLeft LandscapeRight Portrait PortraitUpsideDown) ;;
esac
orient_xml=""
for o in "${orients[@]}"; do orient_xml+=$'\t\t'"<string>UIInterfaceOrientation$o</string>"$'\n'; done

cmdline=(--rendering-method "$RENDER_METHOD" --rendering-driver "$RENDER_DRIVER")
if [ $DEBUG_LOG = 1 ]; then
	# A sideloaded app is sandboxed to its container; user:// resolves inside it.
	if [ "$PROFILE" = sideload ]; then cmdline+=(--verbose --log-file "user://logs/$NAME-godot.log")
	else cmdline+=(--verbose --log-file "/var/mobile/Documents/$NAME-godot.log"); fi
fi
cmd_xml=""
for a in "${cmdline[@]}"; do cmd_xml+=$'\t\t'"<string>$(xml_escape "$a")</string>"$'\n'; done

plist=$(<"$HERE/templates/Info.plist.in")
plist=${plist//@ORIENTATIONS@/${orient_xml%$'\n'}}
plist=${plist//@GODOT_CMDLINE@/${cmd_xml%$'\n'}}
plist=${plist//@DISPLAY_NAME@/$(xml_escape "$DISPLAY_NAME")}
plist=${plist//@NAME@/$NAME}
plist=${plist//@BUNDLE_ID@/$BUNDLE_ID}
plist=${plist//@VERSION@/$VERSION}
plist=${plist//@BUILD@/$BUILD_NUM}
printf '%s\n' "$plist" >"$APP/Info.plist"
ENT="$WORK/entitlements-$PROFILE.plist"
if [ "$PROFILE" = sideload ]; then ents=$(<"$HERE/templates/entitlements-sideload.plist")
else ents=$(<"$HERE/templates/entitlements.plist"); fi
printf '%s\n' "${ents//@BUNDLE_ID@/$BUNDLE_ID}" >"$ENT"
stage_done

# ------------------------------------------------------------------ sign
stage sign
# Entitlements belong to the main executable only; the framework gets a plain ad-hoc signature.
[ $CSHARP = 0 ] || "$TC_BIN/ldid" -S "$FW/$NAME" || fail "ldid failed on $NAME.framework"
"$TC_BIN/ldid" -S"$ENT" "$APP/$NAME" || fail "ldid failed on $NAME"
find "$APP" -type d -exec chmod 755 {} + && find "$APP" -type f -exec chmod 644 {} +
chmod 755 "$APP/$NAME"
[ $CSHARP = 0 ] || chmod 755 "$FW/$NAME"
stage_done

# ------------------------------------------------------------------ package
stage package
artifact() { emit "{\"type\":\"artifact\",\"kind\":\"$1\",\"profile\":\"$PROFILE\",\"path\":$(json_str "$2"),\"size\":$(stat -c%s "$2")}"; log "$1 ($PROFILE): $2 ($(stat -c%s "$2") bytes)"; }
if [ $WANT_DEB = 1 ]; then
	pkg=$(tr '[:upper:]' '[:lower:]' <<<"$BUNDLE_ID")
	deb_root="$WORK/deb"
	rm -rf "$deb_root" && mkdir -p "$deb_root/var/jb/Applications" "$deb_root/DEBIAN"
	cp -a "$APP" "$deb_root/var/jb/Applications/"
	cat >"$deb_root/DEBIAN/control" <<EOF
Package: $pkg
Name: $DISPLAY_NAME
Version: $VERSION-$BUILD_NUM
Architecture: iphoneos-arm64
Description: $DISPLAY_NAME (Godot $(godot_ver_norm "$GODOT_VERSION")) built with GodotPod
Maintainer: GodotPod
Author: GodotPod
Section: Games
EOF
	rm -f "$OUT/${pkg}_"*"_iphoneos-arm64.deb"
	DEB="$OUT/${pkg}_${VERSION}-${BUILD_NUM}_iphoneos-arm64.deb"
	dpkg-deb --root-owner-group -Zgzip -b "$deb_root" "$DEB" >/dev/null || fail "dpkg-deb failed"
	artifact deb "$DEB"
fi
if [ $WANT_IPA = 1 ]; then
	ipa_root="$WORK/ipa"
	rm -rf "$ipa_root" && mkdir -p "$ipa_root/Payload"
	cp -a "$APP" "$ipa_root/Payload/"
	# Each profile replaces only its own previous ipa.
	suffix=""
	[ "$PROFILE" = jailbreak ] || suffix="-$PROFILE"
	for old in "$OUT/${NAME}_"*.ipa; do
		case $old in *-sideload.ipa) mine=sideload ;; *) mine=jailbreak ;; esac
		if [ "$mine" = "$PROFILE" ]; then rm -f "$old"; fi
	done
	rm -f "$WORK/$NAME.ipa"
	IPA="$OUT/${NAME}_${VERSION}-${BUILD_NUM}${suffix}.ipa"
	(cd "$ipa_root" && zip -qr -X "$WORK/$NAME.ipa" Payload) || fail "zip failed"
	mv "$WORK/$NAME.ipa" "$IPA"
	artifact ipa "$IPA"
fi
emit "{\"type\":\"binary\",\"path\":$(json_str "$OBJ/$NAME")}"
stage_done
log "done"
