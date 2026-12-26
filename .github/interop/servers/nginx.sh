# nginx with its DAV module and the extension that adds PROPFIND and LOCK.
install_packages nginx libnginx-mod-http-dav-ext
sudo systemctl stop nginx || true
printf "%s:%s\n" "$user" "$(openssl passwd -apr1 "$password")" >"$data/users"
sudo install -d -o www-data -g www-data "$data/nginx" "$data/nginx/files" "$data/nginx-temp"
cat >"$data/nginx.conf" <<EOF
load_module /usr/lib/nginx/modules/ngx_http_dav_ext_module.so;
user www-data;
pid $data/nginx.pid;
error_log $data/nginx.log;
events {}
http {
  access_log off;
  client_max_body_size 0;
  client_body_temp_path $data/nginx-temp;
  dav_ext_lock_zone zone=locks:10m;
  server {
    listen 127.0.0.1:8082;
    root $data/nginx;
    auth_basic interop;
    auth_basic_user_file $data/users;
    dav_methods PUT DELETE MKCOL COPY MOVE;
    dav_ext_methods PROPFIND OPTIONS LOCK UNLOCK;
    dav_ext_lock zone=locks;
    dav_access user:rw group:r all:r;
  }
}
EOF
sudo nginx -t -c "$data/nginx.conf"
sudo nginx -c "$data/nginx.conf"
wait_for port_open 127.0.0.1 8082
target nginx PROTOCOL=dav PORT=8082 USER=$user PASSWORD=$password PATH=/files "RESTART=$(restart_command "sudo pkill nginx; sleep 2; sudo nginx -c $data/nginx.conf")"
