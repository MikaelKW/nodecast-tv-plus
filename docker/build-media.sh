#!/bin/sh
set -eu

version=9.0.2
digest=8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e
fingerprint=FCF986EA15E6E293A5644F10B4322F04D67658D8
root=/opt/media
record="$root/share/nodecast-runtime"
mkdir -p "$record/sources" /tmp/media-source /tmp/media-keyring
chmod 700 /tmp/media-keyring
export GNUPGHOME=/tmp/media-keyring
cd /tmp/media-source

curl --fail --location --retry 3 --proto '=https' -o source.tar.xz "https://ffmpeg.org/releases/ffmpeg-$version.tar.xz"
curl --fail --location --retry 3 --proto '=https' -o source.tar.xz.asc "https://ffmpeg.org/releases/ffmpeg-$version.tar.xz.asc"
curl --fail --location --retry 3 --proto '=https' -o release-key.asc https://ffmpeg.org/ffmpeg-devel.asc
printf '%s  source.tar.xz\n' "$digest" | sha256sum --check --strict
gpg --batch --import release-key.asc
# Verify both the expected identity and the detached signature. No keyserver trust.
gpg --batch --with-colons --fingerprint "$fingerprint" | grep -F "fpr:::::::::$fingerprint:"
gpg --batch --status-fd 1 --verify source.tar.xz.asc source.tar.xz > signature-status
grep -F "[GNUPG:] VALIDSIG $fingerprint " signature-status
cp source.tar.xz "$record/sources/ffmpeg-$version.tar.xz"
cp source.tar.xz.asc "$record/sources/ffmpeg-$version.tar.xz.asc"
cp release-key.asc "$record/sources/ffmpeg-release-key.asc"

# Rockchip MPP (arm64 only) provides the h264_rkmpp/hevc_rkmpp encoders on
# RK35xx boards. It is built as a static library from a pinned upstream
# revision, so the runtime image needs no extra shared library.
mpp_release=1.1.0
mpp_revision=c08762ebfadeb4e986d2fed993bc7a54862d3ebe
mpp_digest=82da3d7ea5926021d48fcaf56cde2e6cb39c3eaad11e06f3cf2a9bfbb3133852
mpp_root=/opt/rockchip-mpp
if [ "${TARGETARCH:?}" = arm64 ]; then
    curl --fail --location --retry 3 --proto '=https' -o mpp-source.tar.gz \
        "https://github.com/rockchip-linux/mpp/archive/$mpp_revision.tar.gz"
    printf '%s  mpp-source.tar.gz\n' "$mpp_digest" | sha256sum --check --strict
    cp mpp-source.tar.gz "$record/sources/rockchip-mpp-$mpp_revision.tar.gz"
    mkdir mpp-source
    tar -xzf mpp-source.tar.gz -C mpp-source --strip-components=1
    # MPP identifies the chip from /proc/device-tree/compatible, which container
    # runtimes hide. Let it fall back to a read-only copy that the host shares,
    # so the container keeps its default protections.
    cat > "$record/sources/rockchip-mpp-soc-name.patch" <<'PATCH'
--- a/osal/mpp_soc.c
+++ b/osal/mpp_soc.c
@@ -1113,6 +1113,12 @@
     char *ptr = NULL;
     rk_s32 fd = open(path, O_RDONLY);

+    /* NodeCast TV Plus: containers hide /proc/device-tree. */
+    if (fd < 0) {
+        path = "/run/rockchip/compatible";
+        fd = open(path, O_RDONLY);
+    }
+
     if (fd < 0) {
         mpp_err("open %s error\n", path);
     } else {
PATCH
    patch -d mpp-source -p1 --fuzz=0 < "$record/sources/rockchip-mpp-soc-name.patch"
    cmake -S mpp-source -B mpp-build -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX="$mpp_root" -DBUILD_TEST=OFF
    cmake --build mpp-build -j "${BUILD_JOBS:-4}"
    cmake --install mpp-build
    find "$mpp_root" -name 'librockchip_mpp.so*' -delete
    mpp_pc=$(find "$mpp_root" -name rockchip_mpp.pc)
    sed -i 's/^Libs: \(.*\)$/Libs: \1 -lpthread/' "$mpp_pc"
    PKG_CONFIG_PATH=$(dirname "$mpp_pc")
    export PKG_CONFIG_PATH
    cp mpp-source/LICENSES/Apache-2.0 "$record/COPYING.rockchip-mpp.Apache-2.0"
    cp mpp-source/LICENSES/MIT "$record/COPYING.rockchip-mpp.MIT"
    printf 'release=%s\nrevision=%s\nsource_sha256=%s\npkgconfig_version=%s\n' \
        "$mpp_release" "$mpp_revision" "$mpp_digest" "$(pkg-config --modversion rockchip_mpp)" \
        > "$record/rockchip-mpp-source.txt"
fi

tar -xf source.tar.xz
cd "ffmpeg-$version"

# Keep the native media formats, paired tools and application-used filters.
# External decoders below preserve common catalogue formats. Build tools and
# development headers never enter the runtime stage.
set -- --prefix="$root" --disable-debug --disable-doc --disable-ffplay \
    --disable-shared --enable-static --enable-gpl --disable-autodetect \
    --enable-gnutls --enable-libx264 --enable-libx265 --enable-libaom \
    --enable-libdav1d --enable-libvpx --enable-libopus --enable-libvorbis \
    --enable-libtheora --enable-libmp3lame --enable-libspeex \
    --enable-libopenjpeg --enable-libwebp --enable-libass \
    --enable-libfontconfig --enable-libfreetype --enable-libfribidi \
    --enable-libharfbuzz --enable-libsoxr --enable-libxml2 \
    --enable-libcodec2 --enable-libgme --enable-libgsm --enable-libopenmpt \
    --enable-libjxl --disable-librsvg --disable-decoder=librsvg \
    --enable-libsnappy --enable-libzvbi \
    --enable-libbluray \
    --enable-zlib --enable-bzlib --enable-iconv --enable-network \
    --enable-vaapi --enable-libdrm --enable-ffnvcodec --enable-nvenc \
    --enable-nvdec --enable-cuvid --enable-cuda-llvm
if [ "${TARGETARCH:?}" = amd64 ]; then
    set -- "$@" --enable-libvpl
fi
# Rockchip MPP is Apache-2.0 licensed, which FFmpeg accepts only under GPLv3
# (--enable-version3). NodeCast TV Plus itself is GPL-3.0-only.
if [ "${TARGETARCH:?}" = arm64 ]; then
    set -- "$@" --enable-rkmpp --enable-version3
fi
./configure "$@"
cp ffbuild/config.log "$record/ffmpeg-config.log"
cp config.h "$record/ffmpeg-config.h"
# COPYING.FFmpeg carries the licence of this build: GPLv3 when Rockchip MPP
# is enabled, GPLv2 otherwise. ffmpeg-license.txt records FFmpeg's own label.
if [ "${TARGETARCH:?}" = arm64 ]; then
    cp COPYING.GPLv3 "$record/COPYING.FFmpeg"
else
    cp COPYING.GPLv2 "$record/COPYING.FFmpeg"
fi
cp COPYING.LGPLv2.1 "$record/COPYING.LGPLv2.1"
sed -n 's/^#define FFMPEG_LICENSE "\(.*\)"$/\1/p' config.h > "$record/ffmpeg-license.txt"
grep -q . "$record/ffmpeg-license.txt"
printf 'version=%s\nsource_sha256=%s\nsigning_fingerprint=%s\narchitecture=%s\n' \
    "$version" "$digest" "$fingerprint" "$TARGETARCH" > "$record/ffmpeg-source.txt"
printf '%s\n' "$@" > "$record/configure-arguments.txt"
make -j "${BUILD_JOBS:-4}"
make install
dpkg-query -W > "$record/build-packages.txt"
"$root/bin/ffmpeg" -version > "$record/ffmpeg-version.txt"
"$root/bin/ffprobe" -version > "$record/ffprobe-version.txt"
