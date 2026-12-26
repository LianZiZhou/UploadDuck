# Microsoft's emulator of Azure Blob Storage, with its well-known account.
docker run --detach --name azurite --publish 127.0.0.1:10000:10000 \
  mcr.microsoft.com/azure-storage/azurite:3.38.0@sha256:c26024d62bf4a5b88a40968afd217234c00e1fc9a4790dc6105d1ca7979f6eec \
  azurite-blob --blobHost 0.0.0.0 --disableTelemetry
wait_for port_open 127.0.0.1 10000
key=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==
target azurite PROTOCOL=azure VENDOR=azurite PORT=10000 USER=devstoreaccount1 "PASSWORD=$key" PATH=/interop "RESTART=docker restart azurite"
