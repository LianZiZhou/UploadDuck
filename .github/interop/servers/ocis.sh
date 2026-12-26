# ownCloud Infinite Scale. Passwords are switched on, because nobody can use a browser here.
docker run --detach --name ocis --publish 127.0.0.1:9200:9200 \
  --env OCIS_URL=https://localhost:9200 --env OCIS_INSECURE=true --env PROXY_ENABLE_BASIC_AUTH=true --env "IDM_ADMIN_PASSWORD=$password" \
  --entrypoint /bin/sh owncloud/ocis:8.0.12@sha256:8cf7684eabb3ecb5c0fb1f639d5ef43ad378b4401c4f3a8f3356a1662a4ef760 \
  -c 'ocis init --insecure true || true; exec ocis server'
ready() { curl --silent --insecure --fail --user "admin:$password" https://localhost:9200/graph/v1.0/me/drives; }
wait_for ready
curl --silent --show-error --insecure --fail --user "admin:$password" --request MKCOL https://localhost:9200/dav/files/admin/interop
target ocis PROTOCOL=owncloud HOST=localhost PORT=9200 USER=admin PASSWORD=$password PATH=/Personal/interop "RESTART=docker restart ocis"
