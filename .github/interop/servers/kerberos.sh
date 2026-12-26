# OpenSSH and Apache with mod_auth_gssapi, both with tickets of a KDC of MIT Kerberos. The realm only has encryption types with
# SHA-2, which the tests in test/core/kerberos cannot check against an independent KDC.
readonly realm=QUACK.TEST types=aes256-cts-hmac-sha384-192
sudo tee /etc/krb5.conf >/dev/null <<EOF
[libdefaults]
default_realm = $realm
dns_lookup_kdc = false
dns_canonicalize_hostname = false
permitted_enctypes = $types
[realms]
$realm = {
  kdc = 127.0.0.1:8888
}
[domain_realm]
localhost = $realm
EOF
install_packages krb5-kdc krb5-admin-server krb5-user openssh-server apache2 libapache2-mod-auth-gssapi
create_user

sudo systemctl stop krb5-kdc krb5-admin-server ssh.socket ssh.service apache2 || true
sudo tee /etc/krb5kdc/kdc.conf >/dev/null <<EOF
[realms]
$realm = {
  kdc_listen = 127.0.0.1:8888
  kdc_tcp_listen = 127.0.0.1:8888
  master_key_type = $types
  supported_enctypes = $types:normal
}
EOF
sudo kdb5_util create -s -r "$realm" -P "$password"
for query in "addprinc -pw $password $user" "addprinc -randkey host/localhost" "addprinc -randkey HTTP/localhost" \
  "ktadd -k /etc/krb5.keytab host/localhost" "ktadd -k $data/http.keytab HTTP/localhost"; do sudo kadmin.local -q "$query"; done
sudo chown www-data "$data/http.keytab"
sudo krb5kdc
wait_for port_open 127.0.0.1 8888
kinit -c "FILE:$data/tickets" "$user" <<<"$password"
klist -e -c "FILE:$data/tickets"
echo "KRB5CCNAME=FILE:$data/tickets" >>"$GITHUB_ENV"

sudo install -d /run/sshd
ssh-keygen -q -t ed25519 -N "" -f "$data/host_key"
printf "%s\n" "Port 2211" "ListenAddress 127.0.0.1" "HostKey $data/host_key" "PidFile $data/sshd.pid" "UsePAM yes" "StrictModes no" \
  "Subsystem sftp internal-sftp" "AuthenticationMethods gssapi-with-mic" "GSSAPIAuthentication yes" "GSSAPIStrictAcceptorCredentials no" >"$data/sshd.conf"
user_folder openssh-kerberos
sudo /usr/sbin/sshd -f "$data/sshd.conf"
wait_for port_open 127.0.0.1 2211

sudo install -d -o www-data -g www-data "$data/apache" "$data/apache-locks"
cat >"$data/apache.conf" <<EOF
ServerRoot /usr/lib/apache2
ServerName localhost
PidFile $data/apache.pid
ErrorLog $data/apache.log
User www-data
Group www-data
Listen 127.0.0.1:8091
LoadModule mpm_event_module modules/mod_mpm_event.so
LoadModule authn_core_module modules/mod_authn_core.so
LoadModule authz_core_module modules/mod_authz_core.so
LoadModule authz_user_module modules/mod_authz_user.so
LoadModule auth_gssapi_module modules/mod_auth_gssapi.so
LoadModule dav_module modules/mod_dav.so
LoadModule dav_fs_module modules/mod_dav_fs.so
DocumentRoot $data/apache
DavLockDB $data/apache-locks/lock
<Directory $data/apache>
  Dav On
  AuthType GSSAPI
  AuthName interop
  GssapiCredStore keytab:$data/http.keytab
  GssapiAllowedMech krb5
  Require valid-user
</Directory>
EOF
sudo apache2 -t -f "$data/apache.conf"
sudo apache2 -f "$data/apache.conf"
wait_for port_open 127.0.0.1 8091

# Without PASSWORD: the login has to work with the ticket alone.
target openssh-kerberos PROTOCOL=sftp HOST=localhost PORT=2211 USER=$user PATH=/home/$user/openssh-kerberos "RESTART=$(restart_command "sudo pkill sshd; sleep 1; sudo /usr/sbin/sshd -f $data/sshd.conf")"
target apache-kerberos PROTOCOL=dav HOST=localhost PORT=8091 PATH=/ "RESTART=$(restart_command "sudo pkill apache2; sleep 2; sudo apache2 -f $data/apache.conf")"
