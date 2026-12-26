# vsftpd, which refuses data connections that do not resume the TLS session.
install_packages vsftpd
sudo systemctl stop vsftpd
create_user
create_certificate
sudo tee /etc/vsftpd-interop.conf >/dev/null <<EOF
listen=YES
listen_address=127.0.0.1
listen_port=2121
background=YES
anonymous_enable=NO
local_enable=YES
write_enable=YES
local_umask=022
utf8_filesystem=YES
pam_service_name=vsftpd
secure_chroot_dir=/var/run/vsftpd/empty
pasv_min_port=30000
pasv_max_port=30200
ssl_enable=YES
force_local_logins_ssl=NO
force_local_data_ssl=NO
require_ssl_reuse=YES
ssl_ciphers=HIGH
rsa_cert_file=$data/server.crt
rsa_private_key_file=$data/server.key
xferlog_enable=YES
EOF
sudo install -d /var/run/vsftpd/empty
user_folder vsftpd
user_folder vsftpd-tls
sudo vsftpd /etc/vsftpd-interop.conf
wait_for port_open 127.0.0.1 2121
restart=$(restart_command "sudo pkill vsftpd; sleep 1; sudo vsftpd /etc/vsftpd-interop.conf")
target vsftpd PROTOCOL=ftp PORT=2121 USER=$user PASSWORD=$password PATH=/home/$user/vsftpd "RESTART=$restart"
target vsftpd-tls PROTOCOL=ftps PORT=2121 USER=$user PASSWORD=$password PATH=/home/$user/vsftpd-tls "RESTART=$restart"
