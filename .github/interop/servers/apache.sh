# Apache with mod_dav, once with Basic and once with Digest authentication.
install_packages apache2 apache2-utils
sudo systemctl stop apache2 || true
htpasswd -bBc "$data/basic.users" "$user" "$password"
printf "%s:interop:%s\n" "$user" "$(printf "%s:interop:%s" "$user" "$password" | md5sum | cut -d " " -f 1)" >"$data/digest.users"
sudo install -d -o www-data -g www-data "$data/apache" "$data/apache/basic" "$data/apache/digest" "$data/apache-locks"
cat >"$data/apache.conf" <<EOF
ServerRoot /usr/lib/apache2
ServerName localhost
PidFile $data/apache.pid
ErrorLog $data/apache.log
User www-data
Group www-data
Listen 127.0.0.1:8081
LoadModule mpm_event_module modules/mod_mpm_event.so
LoadModule authn_core_module modules/mod_authn_core.so
LoadModule authn_file_module modules/mod_authn_file.so
LoadModule authz_core_module modules/mod_authz_core.so
LoadModule authz_user_module modules/mod_authz_user.so
LoadModule auth_basic_module modules/mod_auth_basic.so
LoadModule auth_digest_module modules/mod_auth_digest.so
LoadModule dav_module modules/mod_dav.so
LoadModule dav_fs_module modules/mod_dav_fs.so
DocumentRoot $data/apache
DavLockDB $data/apache-locks/lock
<Directory $data/apache>
  Dav On
  AuthName interop
  Require valid-user
</Directory>
<Directory $data/apache/basic>
  AuthType Basic
  AuthBasicProvider file
  AuthUserFile $data/basic.users
</Directory>
<Directory $data/apache/digest>
  AuthType Digest
  AuthDigestProvider file
  AuthUserFile $data/digest.users
</Directory>
EOF
sudo apache2 -t -f "$data/apache.conf"
sudo apache2 -f "$data/apache.conf"
wait_for port_open 127.0.0.1 8081
restart=$(restart_command "sudo pkill apache2; sleep 2; sudo apache2 -f $data/apache.conf")
target apache-basic PROTOCOL=dav PORT=8081 USER=$user PASSWORD=$password PATH=/basic "RESTART=$restart"
target apache-digest PROTOCOL=dav PORT=8081 USER=$user PASSWORD=$password PATH=/digest "RESTART=$restart"
