#!/usr/bin/env bash
# Signs the published Android package with the permanent IPTV BURO key.
#
# Gradle signs a debug build with a key it invents on each fresh CI runner, so every release up to
# 4.5.0 carried a different certificate and Android refused to install one over another. This
# replaces that signature and refuses any key but the one pinned below: publishing under another
# certificate would force every user to uninstall, which erases their profiles and favourites.
#
# Usage: sign-android-apk.sh <unsigned-or-debug.apk> <output.apk>
# Needs: ANDROID_HOME, ANDROID_SIGNING_KEYSTORE (path), ANDROID_SIGNING_PASSWORD.
set -euo pipefail

# The certificate is public (it is inside every APK). Never change this value for a new release.
EXPECTED_CERT_SHA256="64a508104c96d08b143d0764df8851f8aa78ee46f55a5046c57790b9030ff07e"

input="${1:?input APK}"
output="${2:?output APK}"
: "${ANDROID_HOME:?}" "${ANDROID_SIGNING_KEYSTORE:?}" "${ANDROID_SIGNING_PASSWORD:?}"
export ANDROID_SIGNING_PASSWORD

jar="$(find "$ANDROID_HOME/build-tools" -path '*/lib/apksigner.jar' | sort -V | tail -n 1)"
[[ -n "$jar" ]] || { echo "apksigner was not found in the Android SDK." >&2; exit 1; }

rm -f "$output"
trap 'status=$?; [[ $status -eq 0 ]] || rm -f "$output"' EXIT
java -jar "$jar" sign \
  --ks "$ANDROID_SIGNING_KEYSTORE" --ks-type PKCS12 --ks-key-alias iptvburo \
  --ks-pass env:ANDROID_SIGNING_PASSWORD \
  --v4-signing-enabled false \
  --out "$output" "$input"

certificates="$(java -jar "$jar" verify --print-certs "$output" |
  sed -n 's/.*certificate SHA-256 digest: *\([0-9a-f]*\).*/\1/p' | sort -u)"
if [[ "$certificates" != "$EXPECTED_CERT_SHA256" ]]; then
  echo "The APK is not signed with the permanent IPTV BURO key (found: ${certificates:-none})." >&2
  exit 1
fi
echo "Signed with the permanent IPTV BURO key."
