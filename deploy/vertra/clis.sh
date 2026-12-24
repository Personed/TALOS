#!/bin/sh
# Linux/amd64, ADR 9015. Extract as root, then check the actual programs offline as the runner's user.
# Each package lives in its own directory. Only Cursor owns "agent", including when Grok is present.
set -eu
mode=${1:?install or verify}
root=${2:-/opt/talos-clis}
case "$mode" in
  install)
    mkdir -p "$root/bin"
    scratch=$(mktemp -d)
    ;;
  verify)
    scratch=$(mktemp -d)
    export HOME="$scratch" CI=true DISABLE_AUTOUPDATER=1 AGY_CLI_DISABLE_AUTO_UPDATE=true
    export OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1
    printf '{'
    separator=
    ;;
  *) exit 2 ;;
esac
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"

install_cli() {
  dir=$root/$name
  mkdir -p "$dir"
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 300 "$url" -o payload
  case ${#digest} in
    128) sum=sha512sum ;;
    64) sum=sha256sum ;;
    *) exit 1 ;;
  esac
  echo "$digest  payload" | "$sum" -c -
  case "$name" in
    claude|opencode|cursor) tar --no-same-owner -xzf payload --strip-components=1 -C "$dir" ;;
    codex) tar --no-same-owner -xzf payload --strip-components=3 -C "$dir" package/vendor/x86_64-unknown-linux-musl ;;
    antigravity|devin) tar --no-same-owner -xzf payload -C "$dir" ;;
    grok) mv payload "$dir/grok" ;;
    *) exit 1 ;;
  esac
  rm -f payload
  chmod 755 "$dir/$entry"
  ln -s "../$name/$entry" "$root/bin/$bin"
}

verify_cli() {
  test "$(command -v "$bin")" = "$root/bin/$bin"
  # No account, model discovery, prompt or network. Never start two programs together.
  actual=$(timeout -k 3 30 "$bin" --version </dev/null)
  case "$actual" in
    "$version"|"$version ("*|"$bin $version ("*|"codex-cli $version") ;;
    *) echo "Unexpected $name version: $actual" >&2; exit 1 ;;
  esac
  echo "$name $version" >&2
  printf '%s"%s":{"version":"%s"}' "$separator" "$name" "$version"
  separator=,
}

# name, command, path in package, version, official URL and digest of the pinned Linux artifact.
while read -r name bin entry version url digest; do
  if [ "$mode" = install ]; then install_cli; else verify_cli; fi
done <<'PACKAGES'
claude claude claude 2.1.358 https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.358.tgz 849ceaecafa85b02d901ee95969080be4d961376502b26f34af7811376bef550f920240792873e279c2ed5a89a6c9b9369f308987112f62f4241823a2df17528
codex codex bin/codex 0.180.0 https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-linux-x64.tgz 27834356eb39a264c22bea2737e6bc28551c5e63f675d737141fc53e292b1907c8539789c8c67fe60bb96efa78f7ef696dbbf1d98c0ee950ccaa64fe6ab73242
opencode opencode bin/opencode 1.19.6 https://registry.npmjs.org/opencode-linux-x64/-/opencode-linux-x64-1.19.6.tgz 494412d36deee3afb6fb03147a3d429bc5521691d477673a70ee26dabeecb9168282b7488d1d625ebede6e5df5c5bfe01f36984bae719e3d5fc51a87a73854d4
devin devin bin/devin 3000.18.2 https://static.devin.ai/cli/3000.18.2/devin-3000.18.2-x86_64-unknown-linux.tar.gz 62ce560074330aee1276a6823c1793660f040e91ecd3b289fbf70f8bcc8fe8a4
antigravity agy antigravity 1.6.4 https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272
cursor agent cursor-agent 2026.12.23-045d656 https://downloads.cursor.com/lab/2026.12.23-045d656/linux/x64/agent-cli-package.tar.gz a3e30342107d18925ec8f0caaddfdaea187ea05b7d8498259c34e3bbb5635094
grok grok grok 1.0.116 https://x.ai/cli/grok-1.0.116-linux-x86_64 96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0
PACKAGES
if [ "$mode" = verify ]; then printf '}\n'; fi
