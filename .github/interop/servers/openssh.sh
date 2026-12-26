# OpenSSH of the distribution, with one port for each kind of login.
install_packages openssh-server
create_user
sudo install -d /run/sshd
ssh-keygen -q -t ed25519 -N "" -f "$data/host_key"
ssh-keygen -q -t ed25519 -N "" -f "$data/key"
cp "$data/key.pub" "$data/authorized_keys"
# The certificate belongs to a key that the server does not know.
ssh-keygen -q -t ed25519 -N "" -f "$data/authority"
ssh-keygen -q -t ed25519 -N "" -f "$data/certified"
ssh-keygen -q -s "$data/authority" -I interop -n "$user" -V -1d:+30d "$data/certified.pub"

sshd_config() { # NAME PORT METHOD LINE...
  local name=$1 port=$2 method=$3
  shift 3
  {
    printf "%s\n" "Port $port" "ListenAddress 127.0.0.1" "HostKey $data/host_key" "PidFile $data/sshd-$name.pid" \
      "UsePAM yes" "StrictModes no" "PermitRootLogin no" "Subsystem sftp internal-sftp" "AuthenticationMethods $method" \
      "PasswordAuthentication no" "KbdInteractiveAuthentication no" "AuthorizedKeysFile none" | grep -v "^${1%% *} "
    printf "%s\n" "$@"
  } >"$data/sshd-$name.conf"
  user_folder "$name"
}
sshd_config openssh-password 2201 password "PasswordAuthentication yes"
sshd_config openssh-key 2202 publickey "AuthorizedKeysFile $data/authorized_keys"
sshd_config openssh-cert 2203 publickey "TrustedUserCAKeys $data/authority.pub"
sshd_config openssh-kbdint 2204 keyboard-interactive "KbdInteractiveAuthentication yes"

# Ends the open connections as well, like a crash.
cat >"$data/restart.sh" <<EOF
sudo pkill sshd
sleep 1
for config in $data/sshd-*.conf; do sudo /usr/sbin/sshd -f "\$config"; done
EOF
sudo systemctl stop ssh.socket ssh.service || true
bash "$data/restart.sh" || true

for port in 2201 2202 2203 2204; do wait_for port_open 127.0.0.1 $port; done
restart=$(restart_command "bash $data/restart.sh")
target openssh-password PROTOCOL=sftp PORT=2201 USER=$user PASSWORD=$password PATH=/home/$user/openssh-password "RESTART=$restart"
target openssh-key PROTOCOL=sftp PORT=2202 USER=$user "KEY=$data/key" PATH=/home/$user/openssh-key "RESTART=$restart"
target openssh-cert PROTOCOL=sftp PORT=2203 USER=$user "KEY=$data/certified" PATH=/home/$user/openssh-cert "RESTART=$restart"
target openssh-kbdint PROTOCOL=sftp PORT=2204 USER=$user PASSWORD=$password PATH=/home/$user/openssh-kbdint "RESTART=$restart"
