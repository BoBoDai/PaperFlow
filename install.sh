#!/bin/sh
# PaperFlow macOS installer
# Usage: curl -fsSL https://raw.githubusercontent.com/BoBoDai/PaperFlow/main/install.sh | sh
set -eu

REPO="BoBoDai/PaperFlow"
APP_NAME="PaperFlow.app"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This installer is for macOS. Download Windows/Linux installers at:" >&2
  echo "  https://github.com/${REPO}/releases/latest" >&2
  exit 1
fi

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  arm64)  ARCH="aarch64" ;;
  x86_64) ARCH="x64" ;;
  *)
    echo "Unsupported macOS architecture: ${ARCH_RAW}" >&2
    exit 1
    ;;
esac

if [ -n "${PAPERFLOW_VERSION:-}" ]; then
  VERSION="${PAPERFLOW_VERSION#v}"
else
  TAG="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1)"
  if [ -z "$TAG" ]; then
    echo "Failed to resolve the latest PaperFlow release from GitHub." >&2
    exit 1
  fi
  VERSION="${TAG#v}"
fi

DMG_NAME="PaperFlow_${VERSION}_${ARCH}.dmg"
DMG_URL="https://github.com/${REPO}/releases/download/v${VERSION}/${DMG_NAME}"

TMP_DIR="$(mktemp -d)"
MOUNT_DIR="${TMP_DIR}/mnt"
DMG_PATH="${TMP_DIR}/${DMG_NAME}"

cleanup() {
  if [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -quiet 2>/dev/null || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

echo "Downloading PaperFlow v${VERSION} (${ARCH})..."
curl -fSL --progress-bar "$DMG_URL" -o "$DMG_PATH"

mkdir -p "$MOUNT_DIR"
hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MOUNT_DIR" -quiet

if [ ! -d "${MOUNT_DIR}/${APP_NAME}" ]; then
  echo "Expected ${APP_NAME} inside ${DMG_NAME}, but it was not found." >&2
  exit 1
fi

if [ -w "/Applications" ]; then
  INSTALL_DIR="/Applications"
else
  INSTALL_DIR="${HOME}/Applications"
  mkdir -p "$INSTALL_DIR"
fi

DEST="${INSTALL_DIR}/${APP_NAME}"
echo "Installing to ${DEST}..."
rm -rf "$DEST"
ditto "${MOUNT_DIR}/${APP_NAME}" "$DEST"
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

echo "Installed PaperFlow v${VERSION} to ${DEST}."
echo "Launch it from Spotlight or run: open -a PaperFlow"
