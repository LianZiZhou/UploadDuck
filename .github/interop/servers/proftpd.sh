# ProFTPD. mod_tls demands resumed sessions on data connections unless NoSessionReuseRequired is set.
install_packages proftpd-core proftpd-mod-crypto
sudo systemctl stop proftpd || true
create_user
create_certificate
sudo tee /etc/proftpd/interop.conf >/dev/null <<EOF
ModulePath /usr/lib/proftpd
LoadModule mod_tls.c
ServerName interop
ServerType standalone
DefaultServer on
DefaultAddress 127.0.0.1
SocketBindTight on
UseIPv6 off
Port 2122
PassivePorts 30300 30500
User proftpd
Group nogroup
Umask 022
AllowOverwrite on
AllowStoreRestart on
AllowRetrieveRestart on
PidFile /run/proftpd-interop.pid
ScoreboardFile /run/proftpd-interop.scoreboard
SystemLog $data/proftpd.log
<IfModule mod_tls.c>
  TLSEngine on
  TLSRequired off
  TLSProtocol TLSv1.2 TLSv1.3
  TLSRSACertificateFile $data/server.crt
  TLSRSACertificateKeyFile $data/server.key
  TLSLog $data/proftpd-tls.log
</IfModule>
EOF
user_folder proftpd
user_folder proftpd-tls
sudo proftpd --configtest --config /etc/proftpd/interop.conf
sudo proftpd --config /etc/proftpd/interop.conf
wait_for port_open 127.0.0.1 2122
restart=$(restart_command "sudo pkill proftpd; sleep 1; sudo proftpd --config /etc/proftpd/interop.conf")
target proftpd PROTOCOL=ftp PORT=2122 USER=$user PASSWORD=$password PATH=/home/$user/proftpd "RESTART=$restart"
target proftpd-tls PROTOCOL=ftps PORT=2122 USER=$user PASSWORD=$password PATH=/home/$user/proftpd-tls "RESTART=$restart"
