# Four Samba servers, each of which accepts a single version of the protocol.
install_packages samba
sudo systemctl stop smbd nmbd || true
create_user

start_samba() { # NAME PORT DIALECT ENCRYPTION
  local name=$1 port=$2 dialect=$3 encryption=$4 state=$data/$1.state config=$data/$1.conf
  sudo install -d -m 755 "$state" "$state/private" "$state/run"
  user_folder "$name"
  cat >"$config" <<EOF
[global]
  server role = standalone server
  smb ports = $port
  interfaces = lo
  bind interfaces only = yes
  disable netbios = yes
  server min protocol = $dialect
  server max protocol = $dialect
  server smb encrypt = $encryption
  map to guest = never
  load printers = no
  passdb backend = tdbsam
  private dir = $state/private
  state directory = $state
  cache directory = $state
  lock directory = $state/run
  pid directory = $state/run
  ncalrpc dir = $state/run/ncalrpc
  log file = $data/$name.log
[interop]
  path = /home/$user/$name
  read only = no
EOF
  testparm --suppress-prompt "$config" >/dev/null
  printf "%s\n%s\n" "$password" "$password" | sudo smbpasswd -c "$config" -s -a "$user"
  sudo smbd --daemon --configfile="$config"
  wait_for port_open 127.0.0.1 "$port"
  # The brackets keep pkill from finding its own command line. The processes of open connections have the same one.
  cat >"$data/restart-$name.sh" <<EOF
sudo pkill --full 'configfil[e]=$config'
sleep 1
sudo smbd --daemon --configfile=$config
EOF
  target "$name" PROTOCOL=smb PORT=$port USER=$user PASSWORD=$password PATH=/interop "EXPECT={\"encrypted\":$5}" "RESTART=$(restart_command "bash $data/restart-$name.sh")"
}
start_samba samba-210 4451 SMB2_10 off false
start_samba samba-300 4452 SMB3_00 off false
start_samba samba-311 4453 SMB3_11 off false
start_samba samba-311-encrypted 4454 SMB3_11 required true
