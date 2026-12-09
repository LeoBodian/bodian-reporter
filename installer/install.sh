#!/bin/sh
# Bodian reporter installer for macOS and Linux.
# Fetched from the reporter's own GitHub release, never from the street:
#   curl -fsSL https://github.com/LeoBodian/bodian-reporter/releases/latest/download/install.sh | sh -s -- 'https://<street>'
# The street is the one argument. The version, zip hash and fingerprints below were signed with the release. The whole
# script is one function, called on the last line, so a download that is cut off runs nothing.

# One value as a single-quoted argument in a command printed back for a person to copy. An apostrophe inside such a
# string is written as '\'' (close the quote, escape one quote, open it again), so a name holding one, a space or a $
# copies back as the same single argument.
quote_arg() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# The typed answer is the first three groups of the main fingerprint or the whole main fingerprint, with spaces allowed
# anywhere. The first three groups typed must match both the value baked into this script and the main line this copy
# prints; any further groups typed must match the main fingerprint group for group.
fingerprint_answer_ok() {
  answer_typed=$1
  answer_main=$2
  answer_printed=$3
  [ -n "$answer_typed" ] || return 1
  [ ${#answer_main} -ge 14 ] || return 1
  [ ${#answer_printed} -ge 14 ] || return 1
  # A base64url group may itself hold a dash, so compare by position, never by splitting the line on dashes.
  answer_main_first3=$(printf '%s' "$answer_main" | cut -c 1-14)
  answer_printed_first3=$(printf '%s' "$answer_printed" | cut -c 1-14)
  [ "$answer_main_first3" = "$answer_printed_first3" ] || return 1
  if [ ${#answer_typed} -eq 14 ]; then
    [ "$answer_typed" = "$answer_main_first3" ] || return 1
    return 0
  fi
  [ ${#answer_typed} -gt 14 ] || return 1
  [ ${#answer_typed} -le ${#answer_main} ] || return 1
  # More than three groups must stop at the end of a group, not in the middle of one. Each group adds five printed
  # characters after the first four, so whole-group lengths are 14, 19, 24 ... 49.
  [ $(( (${#answer_typed} + 1) % 5 )) -eq 0 ] || return 1
  answer_main_prefix=$(printf '%s' "$answer_main" | cut -c "1-${#answer_typed}")
  [ "$answer_typed" = "$answer_main_prefix" ] || return 1
  return 0
}

# Whether this user already has a key saved, decided from this PC alone: no street answer is needed to know. The value
# is never read out or printed.
# Connected means connected to THIS street: the saved address is this street's (as the reporter writes it) and a key
# is saved. A key for another hub does not count.
already_connected() {
  connected_file="$HOME/.bodian-hub-env"
  [ -f "$connected_file" ] || return 1
  grep -Fqx "export BODIAN_HUB_URL='$1'" "$connected_file" || return 1
  grep -Eq "^[[:space:]]*(export[[:space:]]+)?BODIAN_HUB_TOKEN[[:space:]]*=[[:space:]]*'?[^'[:space:]]" "$connected_file"
}

# Ask for the PC name, then run the reporter's own connect and allow steps on the real terminal. Succeeds only when both
# steps finish.
connect_bodian_reporter() {
  connect_target=$1
  connect_street=$2
  host_name=$(hostname 2>/dev/null || printf 'this PC')

  printf '%s\n' "Everyone who can see your floors will see this name."
  printf '%s' "Name this PC on the street (Enter for $host_name): "
  pc_name=''
  read -r pc_name </dev/tty || pc_name=''
  # A quote or a backslash would break the command line; the street does its own cut to 30 characters.
  pc_name=$(printf '%s' "$pc_name" | tr -d '"' | tr -d '\\')

  if [ -n "$pc_name" ]; then
    if ! ( cd "$connect_target" && node reporter.js connect "$connect_street" --name "$pc_name" </dev/tty ); then
      printf '%s\n' "The reporter could not connect. Nothing else was changed."
      retry_command="cd \"$connect_target\" && node reporter.js connect $(quote_arg "$connect_street") --name $(quote_arg "$pc_name")"
      printf '%s\n' "To try again, in the install folder: $retry_command"
      return 1
    fi
  else
    if ! ( cd "$connect_target" && node reporter.js connect "$connect_street" </dev/tty ); then
      printf '%s\n' "The reporter could not connect. Nothing else was changed."
      retry_command="cd \"$connect_target\" && node reporter.js connect $(quote_arg "$connect_street")"
      printf '%s\n' "To try again, in the install folder: $retry_command"
      return 1
    fi
  fi

  if ! ( cd "$connect_target" && node reporter.js allow </dev/tty ); then
    printf '%s\n' "The allow step did not finish. To run it again: cd \"$connect_target\" && node reporter.js allow"
    return 1
  fi
  return 0
}

install_bodian_reporter() {
  set -eu

  # The release fills these in. They sit in single quotes so a checked value can never break out of the string.
  version='__BODIAN_VERSION__'
  zip_sha256='__BODIAN_ZIP_SHA256__'
  fp_main='__BODIAN_FP_MAIN__'
  fp_backup='__BODIAN_FP_BACKUP__'

  # The street is the script's one argument, and only an https address is a street. A line break is refused before the
  # pattern check, so grep cannot be shown one line of a value that holds several. Lower-case it after that, so a typed
  # address is used exactly as the street's own dialog shows it.
  raw_street=${1:-}
  without_breaks=$(printf '%sX' "$raw_street" | tr -d '\n\r')
  if [ "$raw_street" != "${without_breaks%X}" ]; then
    printf '%s\n' "Say the street's address as one argument, like 'https://street.example'. Nothing was installed."
    return 1
  fi
  street=$(printf '%s' "$raw_street" | tr '[:upper:]' '[:lower:]')
  street=$(printf '%s' "$street" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  if ! printf '%s\n' "$street" | grep -Eq '^https://[a-z0-9.-]+(:[0-9]{1,5})?$'; then
    printf '%s\n' "Say the street's address as one argument, like 'https://street.example'. Nothing was installed."
    return 1
  fi

  printf '%s\n' "This installs the Bodian reporter on this PC and connects it to $street."
  printf '%s\n' "It downloads one release zip from GitHub and checks its SHA-256."
  printf '\n'

  # 1. Node.js 22 or newer. This script does not install it on macOS or Linux.
  if ! command -v node >/dev/null 2>&1; then
    printf '%s\n' "Node.js 22 or newer is needed. Install it from https://nodejs.org/ and run this line again."
    return 1
  fi
  node_version=$(node --version 2>/dev/null || true)
  node_major=${node_version#v}
  node_major=${node_major%%.*}
  case $node_major in ''|*[!0-9]*) node_major=0 ;; esac
  if [ "$node_major" -lt 22 ]; then
    printf '%s\n' "Node.js 22 or newer is needed (this is $node_version). Install it from https://nodejs.org/ and run this line again."
    return 1
  fi

  # 2. One folder per user; an existing reporter is updated, never stacked.
  target="$HOME/bodian-reporter"
  if [ -f "$target/reporter.js" ]; then
    # Whether this PC is already connected is a fact about this user's own settings, not a question for the street.
    # The key itself is never read out or printed.
    if already_connected "$street"; then
      printf '%s\n' "The reporter is already installed in $target and is connected."
      printf '%s\n' "To update it, run: cd \"$target\" && node reporter.js update"
      return 0
    fi
    printf '%s' "Connect this PC to $street now? [y/N] "
    answer=''
    read -r answer </dev/tty || answer=''
    case $answer in
      y|Y|yes|YES|Yes) ;;
      *)
        connect_command="cd \"$target\" && node reporter.js connect $(quote_arg "$street")"
        printf '%s\n' "The reporter is already installed but not connected. To connect it: $connect_command"
        return 1
        ;;
    esac
    if connect_bodian_reporter "$target" "$street"; then
      printf '%s\n' "Done. To start the reporter: cd \"$target\" && node reporter.js"
      return 0
    fi
    return 1
  fi
  if [ -e "$target" ]; then
    printf '%s\n' "$target already exists and is not a reporter install. Move it away, then run this line again."
    return 1
  fi

  # 3. One download, from the URL built from the version, checked before anything is unpacked. The INT trap removes
  #    the temp folder and exits 130, so Ctrl+C leaves nothing behind.
  if ! command -v unzip >/dev/null 2>&1; then
    printf '%s\n' "unzip is needed to unpack the release. Install it and run this line again."
    return 1
  fi
  if ! tmp=$(mktemp -d "${TMPDIR:-/tmp}/bodian-reporter.XXXXXX"); then
    printf '%s\n' "Could not make a temporary folder."
    return 1
  fi
  trap 'rm -rf "$tmp"' EXIT
  trap 'rm -rf "$tmp"; exit 130' INT
  trap 'rm -rf "$tmp"; exit 143' TERM

  zip_file="$tmp/bodian-reporter.zip"
  url="https://github.com/LeoBodian/bodian-reporter/releases/download/v${version}/bodian-reporter-${version}.zip"
  printf '%s\n' "Downloading v$version from GitHub..."
  if ! curl -fsSL --proto '=https' --tlsv1.2 -o "$zip_file" "$url"; then
    printf '%s\n' "Could not download the reporter release from GitHub."
    return 1
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$zip_file" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$zip_file" | awk '{print $1}')
  else
    printf '%s\n' "Neither sha256sum nor shasum is available to check the download."
    return 1
  fi
  actual=$(printf '%s' "$actual" | tr 'A-F' 'a-f')
  if [ "$actual" != "$zip_sha256" ]; then
    printf '%s\n' "The download did not match the checksum. Nothing was installed."
    return 1
  fi

  printf '%s\n' "Downloaded and checked. Unpacking..."
  if ! unzip -q "$zip_file" -d "$tmp"; then
    printf '%s\n' "The release zip could not be opened."
    return 1
  fi
  unpacked="$tmp/bodian-reporter"
  if [ ! -f "$unpacked/reporter.js" ]; then
    printf '%s\n' "The release zip did not contain bodian-reporter/reporter.js."
    return 1
  fi

  # 4. What the files really are, before the pairing code is ever asked for. This asks the copy in the temp folder, so
  #    a stop or a wrong answer leaves nothing in the final folder. The person types the first three groups of the
  #    main fingerprint the owner gave them directly, or the whole of it; it must match both the baked value and the
  #    main line this copy prints. Both full fingerprints must also appear in that output.
  if ! fp_output=$(cd "$unpacked" && node reporter.js fingerprint 2>&1); then
    printf '%s\n' "The reporter could not show its fingerprints. Ask the street's owner for the fingerprint, then run this line again. Nothing was installed."
    return 1
  fi

  main_line=$(printf '%s\n' "$fp_output" | sed -n 's/^main:[[:space:]]*//p' | head -n 1)

  printf '%s' "Type the first three groups (or the whole) of the main fingerprint the street's owner gave you (by phone, chat or in person, not from a web page): "
  typed=''
  read -r typed </dev/tty || typed=''
  # Groups read out over the phone may come with spaces instead of dashes: a space between groups counts as a dash.
  typed=$(printf '%s' "$typed" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/[[:space:]]*-[[:space:]]*/-/g' -e 's/[[:space:]][[:space:]]*/-/g')

  case $fp_output in
    *"$fp_main"*) main_seen=1 ;;
    *) main_seen=0 ;;
  esac
  case $fp_output in
    *"$fp_backup"*) backup_seen=1 ;;
    *) backup_seen=0 ;;
  esac
  if [ "$main_seen" -ne 1 ] || [ "$backup_seen" -ne 1 ] || ! fingerprint_answer_ok "$typed" "$fp_main" "$main_line"; then
    printf '\n%s\n' "That did not match the fingerprint this copy carries. Ask the street's owner for the fingerprint, then run this line again. Nothing was installed."
    return 1
  fi

  # 5. Only after the typed groups match is the checked copy moved into its final folder.
  if ! mv "$unpacked" "$target"; then
    printf '%s\n' "Could not move the reporter into $target."
    return 1
  fi

  # 6. Name this PC, then the reporter's own connect and allow steps on the real terminal.
  if ! connect_bodian_reporter "$target" "$street"; then
    return 1
  fi

  # 7. No autostart on macOS or Linux: show the command that keeps it running.
  printf '\n'
  printf '%s\n' "Done. The reporter is installed in $target."
  printf '%s\n' "To start it now:"
  printf '%s\n' "  cd \"$target\" && node reporter.js"
  printf '%s\n' "Keep that window open. To stop it, press Ctrl+C or close the window."
  printf '%s\n' "To uninstall, delete $target (see the reporter README)."
}

install_bodian_reporter "$@"
