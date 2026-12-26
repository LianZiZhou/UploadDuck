# Samba servers that accept a single version of the protocol each, and one that lets guests in.
install_packages samba
sudo systemctl stop smbd nmbd || true
create_user

# Two snapshots as shadow_copy2 expects them. changed.txt has another content in each, deleted.txt exists in the snapshots only.
create_snapshots() { # FOLDER
  sudo -u "$user" bash -euo pipefail -s "$1" <<'EOF'
cd "$1"
old=.snapshots/@GMT-2024.01.01-00.00.00 new=.snapshots/@GMT-2024.01.02-00.00.00
mkdir -p "$old" "$new"
printf one >"$old/changed.txt"
printf second >"$new/changed.txt"
printf current >changed.txt
printf deleted | tee "$old/deleted.txt" >"$new/deleted.txt"
touch -d '2023-12-31 23:00 UTC' "$old/changed.txt" "$old/deleted.txt" "$new/deleted.txt"
touch -d '2024-01-01 23:00 UTC' "$new/changed.txt"
EOF
}

start_samba() { # NAME PORT DIALECT ENCRYPTION ENCRYPTED GUESTS
  local name=$1 port=$2 dialect=$3 encryption=$4 state=$data/$1.state config=$data/$1.conf
  sudo install -d -m 755 "$state" "$state/private" "$state/run"
  user_folder "$name"
  user_folder "$name-dfs"
  # Leads to another share of the same server: clients know it by the address they are connected to.
  sudo -u "$user" ln -s 'msdfs:127.0.0.1\interop' "/home/$user/$name-dfs/link"
  user_folder "$name-snapshots"
  create_snapshots "/home/$user/$name-snapshots"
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
  map to guest = $6
  host msdfs = yes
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
  guest ok = $([ "$6" = never ] && echo no || echo yes)
[dfs]
  path = /home/$user/$name-dfs
  msdfs root = yes
[snapshots]
  path = /home/$user/$name-snapshots
  read only = no
  vfs objects = shadow_copy2
  # The folder of the snapshots is looked up below the mount point of the file system, which is not the share here.
  shadow:mountpoint = /home/$user/$name-snapshots
  shadow:snapdir = .snapshots
  shadow:sort = desc
  shadow:localtime = no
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
  target "$name" PROTOCOL=smb PORT=$port USER=$user PASSWORD=$password PATH=/interop SMB_DFS_LINK=/dfs/link SMB_SNAPSHOTS=/snapshots \
    "EXPECT={\"encrypted\":$5}" "RESTART=$(restart_command "bash $data/restart-$name.sh")"
}
start_samba samba-210 4451 SMB2_10 off false never
start_samba samba-300 4452 SMB3_00 off false never
start_samba samba-311 4453 SMB3_11 off false never
start_samba samba-311-encrypted 4454 SMB3_11 required true never
# A wrong password leads to a login as guest here. The client must not take that for a success, but ask again.
start_samba samba-guest 4455 SMB3_11 off false "bad password"
