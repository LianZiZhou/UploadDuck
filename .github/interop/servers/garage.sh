# Garage, an S3 server that shares no code with those of the tests on Windows.
cat >"$data/garage.toml" <<EOF
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "0.0.0.0:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"
[s3_api]
s3_region = "garage"
api_bind_addr = "0.0.0.0:3900"
root_domain = ".s3.garage.localhost"
EOF
docker run --detach --name garage --publish 127.0.0.1:3900:3900 --volume "$data/garage.toml:/etc/garage.toml:ro" --volume /var/lib/garage \
  dxflrs/garage:v2.6.0@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013
garage() { docker exec garage /garage "$@"; }
wait_for garage status
node=$(garage node id --quiet | cut -d @ -f 1)
garage layout assign --zone dc1 --capacity 1G "$node"
garage layout apply --version 1
access=GK$(openssl rand -hex 12) secret=$(openssl rand -hex 32)
garage key import --yes "$access" "$secret"
garage key allow --create-bucket "$access"
target garage PROTOCOL=s3 PORT=3900 SECURE=false REGION=garage USER=$access PASSWORD=$secret PATH=/interop \
  'OPTIONS={"s3.bucket.virtualhost.disable":"true"}' "RESTART=docker restart garage"
