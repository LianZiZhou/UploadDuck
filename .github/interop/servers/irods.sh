# iRODS with PostgreSQL, from the packages of the iRODS Consortium. Parallel transfers use a host name of the server.
readonly version=5.0.2-0~noble host=irods.interop.test
sudo install -d /etc/apt/keyrings
curl --silent --show-error --fail https://packages.irods.org/irods-signing-key.asc | sudo gpg --dearmor --output /etc/apt/keyrings/irods.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/irods.gpg] https://packages.irods.org/apt/ noble main" | sudo tee /etc/apt/sources.list.d/irods.list
install_packages postgresql "irods-runtime=$version" "irods-icommands=$version" "irods-server=$version" "irods-database-plugin-postgres=$version"
echo "$(hostname -I | cut -d " " -f 1) $host" | sudo tee --append /etc/hosts
sudo systemctl start postgresql
sudo -u postgres psql --command "CREATE USER irods WITH PASSWORD 'testpassword'" --command "CREATE DATABASE \"ICAT\" OWNER irods"
sudo python3 /var/lib/irods/scripts/setup_irods.py --json_configuration_file "$here/irods.json"
sudo systemctl start irods || sudo -u irods irodsServer --daemonize
wait_for port_open "$host" 1247
sudo -u irods --set-home imkdir /tempZone/home/rods/interop
target irods PROTOCOL=irods HOST=$host PORT=1247 USER=rods#tempZone PASSWORD=rods PATH=/tempZone/home/rods/interop
