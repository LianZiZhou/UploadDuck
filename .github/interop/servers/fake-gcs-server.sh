# An emulator of Google Cloud Storage. It accepts every token.
docker run --detach --name gcs --publish 127.0.0.1:4443:4443 \
  fsouza/fake-gcs-server:1.56.1@sha256:797ce226d62f947c009dc40246b30cfb456b8473d8241407f9d6f2c04e4d69ef \
  -scheme http -port 4443 -public-host 127.0.0.1:4443 -external-url http://127.0.0.1:4443
wait_for curl --silent --fail http://127.0.0.1:4443/storage/v1/b?project=interop
target fake-gcs-server PROTOCOL=googlestorage PORT=4443 SECURE=false USER=interop PATH=/interop
