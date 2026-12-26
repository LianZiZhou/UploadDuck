# Nextcloud with SQLite. The protections against many requests would stop the tests.
docker run --detach --name nextcloud --publish 127.0.0.1:8083:80 \
  --env SQLITE_DATABASE=nextcloud --env NEXTCLOUD_ADMIN_USER=admin --env "NEXTCLOUD_ADMIN_PASSWORD=$password" \
  --env "NEXTCLOUD_TRUSTED_DOMAINS=127.0.0.1 localhost" \
  nextcloud:35.0.4-apache@sha256:8c1f902eaa3790823facb734357a6697d606ef483a19a9db2b4999635085cfe1
installed() { curl --silent --fail http://127.0.0.1:8083/status.php | grep --quiet '"installed":true'; }
wait_for installed
occ() { docker exec --user www-data --env "OC_PASS=$password" nextcloud php occ "$@"; }
occ config:system:set auth.bruteforce.protection.enabled --type=boolean --value=false
occ config:system:set ratelimit.protection.enabled --type=boolean --value=false
occ user:add --password-from-env "$user"
curl --silent --show-error --fail --user "$user:$password" --request MKCOL "http://127.0.0.1:8083/remote.php/dav/files/$user/interop"
target nextcloud PROTOCOL=nextcloud PORT=8083 SECURE=false USER=$user PASSWORD=$password PATH=/interop "RESTART=docker restart nextcloud"
