#!/usr/bin/env sh
# Install the Vibevarium CLI from a GitHub Release.
# @REPO@ and @VERSION@ are substituted by the release workflow.
#
# The gh CLI fetches release assets and supports private forks.
set -eu

REPO="@REPO@"
VERSION="@VERSION@"
TAG="cli-v${VERSION}"

# --- detect OS/arch -------------------------------------------------------
os="$(uname -s)"
arch="$(uname -m)"
case "${os}" in
  Linux) target_os="linux" ;;
  Darwin) target_os="darwin" ;;
  *) echo "Unsupported OS: ${os}" >&2; exit 1 ;;
esac
case "${arch}" in
  x86_64 | amd64) target_arch="x64" ;;
  arm64 | aarch64) target_arch="arm64" ;;
  *) echo "Unsupported architecture: ${arch}" >&2; exit 1 ;;
esac
cli_name="${VIBEVARIUM_CLI_NAME:-${TERRARIUM_CLI_NAME:-vibevarium}}"
artifact="${cli_name}-${target_os}-${target_arch}"

if ! command -v gh > /dev/null 2>&1; then
  echo "The gh CLI is required to install ${cli_name}." >&2
  echo "Install it from https://cli.github.com and run 'gh auth login', then retry." >&2
  exit 1
fi

# --- pick an install dir ---------------------------------------------------
if [ -w /usr/local/bin ]; then
  bin_dir="/usr/local/bin"
else
  bin_dir="${HOME}/.local/bin"
  mkdir -p "${bin_dir}"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

echo "Downloading ${artifact} (v${VERSION})…"
gh release download "${TAG}" --repo "${REPO}" \
  --pattern "${artifact}" --pattern "${artifact}.sha256" --dir "${tmp}" --clobber

# --- verify checksum when sha256sum is available ---------------------------
if command -v sha256sum > /dev/null 2>&1 && [ -f "${tmp}/${artifact}.sha256" ]; then
  (cd "${tmp}" && sha256sum -c "${artifact}.sha256")
fi

install -m 0755 "${tmp}/${artifact}" "${bin_dir}/${cli_name}"
echo "Installed ${cli_name} to ${bin_dir}/${cli_name}"

setup_zsh_path() {
  zshrc="${ZDOTDIR:-${HOME}}/.zshrc"
  # Keep the home directory portable and defer PATH expansion to Zsh startup.
  case "${bin_dir}" in
    /usr/local/bin) path_entry=/usr/local/bin ;;
    *) path_entry='$HOME/.local/bin' ;;
  esac
  export_line="    *) export PATH=\"${path_entry}:\$PATH\" ;;"

  if [ -f "${zshrc}" ] && grep -Fqx -e "${export_line}" "${zshrc}"; then
    return 0
  fi
  mkdir -p "$(dirname "${zshrc}")" || return 1
  cat >> "${zshrc}" <<EOF

# Vibevarium CLI
case ":\$PATH:" in
    *":${path_entry}:"*) ;;
${export_line}
esac
EOF
}

case ":${PATH}:" in
  *":${bin_dir}:"*) ;;
  *)
    case "${SHELL:-}" in
      */zsh | zsh)
        if setup_zsh_path; then
          echo "PATH set up in ${zshrc}. Open a new Zsh terminal to run '${cli_name}'."
        else
          echo "Add ${bin_dir} to your PATH to run '${cli_name}'." >&2
        fi
        ;;
      *) echo "Add ${bin_dir} to your PATH to run '${cli_name}'." ;;
    esac
    ;;
esac

"${bin_dir}/${cli_name}" --version || true
