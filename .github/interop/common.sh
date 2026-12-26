# Shared by the scripts in servers/. Sourced by start.sh, which sets `here`.

# Public on purpose: the machine is thrown away and the servers are not reachable from outside.
readonly user=duck password=Quack-4711
readonly data=/srv/interop
targets=()

sudo install -d -m 755 -o "$(id -u)" -g "$(id -g)" "$data"

# target NAME KEY=VALUE...: describes a server. The variables are INTEROP_<NAME>_<KEY>, with _ for - in the name.
target() {
  local name=$1 prefix pair
  shift
  prefix=INTEROP_$(tr "[:lower:]-" "[:upper:]_" <<<"$name")
  for pair in "$@"; do echo "${prefix}_$pair" >>"$GITHUB_ENV"; done
  targets+=("$name")
}
# restart_command COMMANDS: value for RESTART. The test waits until nobody has the output of the command open any more, which
# a server started by it may do for ever.
restart_command() { echo "{ $1; } >>$data/restart.log 2>&1 </dev/null"; }
export_targets() { echo "INTEROP_TARGETS=${targets[*]}" >>"$GITHUB_ENV"; }

install_packages() {
  sudo apt-get update --quiet=2
  sudo DEBIAN_FRONTEND=noninteractive apt-get install --yes --quiet=2 "$@"
}

# Account of the operating system, for servers that use its passwords.
create_user() {
  sudo useradd --create-home --shell /bin/bash "$user"
  sudo chmod 755 "/home/$user"
  echo "$user:$password" | sudo chpasswd
}
# An empty folder in the home folder of the user.
user_folder() { sudo install -d -o "$user" -g "$user" "/home/$user/$1"; }

# Self-signed certificate: $data/server.crt and $data/server.key.
create_certificate() {
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1 \
    -keyout "$data/server.key" -out "$data/server.crt"
  sudo chown root:root "$data/server.key"
  sudo chmod 600 "$data/server.key"
}

# wait_for COMMAND...: repeats a command for up to three minutes.
wait_for() {
  local attempt
  for attempt in $(seq 90); do
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 2
  done
  echo "::error::Gave up waiting for: $*"
  docker ps --all || true
  exit 1
}
port_open() { (exec 3<>"/dev/tcp/$1/$2"); }
