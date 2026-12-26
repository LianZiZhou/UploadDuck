# OpenStack Swift, the "all in one" image of the project, with version 1 authentication.
docker run --detach --name swift --publish 127.0.0.1:8085:8080 \
  openstackswift/saio@sha256:60b17c930782d6ba3ebef755127287a678aa65234caa1a05b1e4e2cf6a40b449
ready() { curl --silent --fail --header "X-Auth-User: test:tester" --header "X-Auth-Key: testing" http://127.0.0.1:8085/auth/v1.0; }
wait_for ready
target swift PROTOCOL=swift PORT=8085 SECURE=false CONTEXT=/auth/v1.0 USER=test:tester PASSWORD=testing PATH=/interop "RESTART=docker restart swift"
