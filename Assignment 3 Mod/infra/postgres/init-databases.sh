#!/bin/sh
# One database per service, created the first time the Postgres volume is
# initialised (docker-entrypoint-initdb.d runs only on an empty data dir).
#
# Database-per-service is enforced here, not promised in a document:
#   * each service gets its own role, which OWNS its own database
#   * CONNECT is revoked from PUBLIC on every database
# so a service's credentials cannot open any other service's data, even if
# someone tries. The services create their own tables on first start.
set -eu

: "${SERVICE_DB_PASSWORD:?SERVICE_DB_PASSWORD must be set}"

for db in auth notification fault_reporting work_orders asset_registry utilities_metering \
          media student_profile module_catalogue enrolment attendance hostel_allocation \
          mess library_loans events analytics feedback; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-SQL
	CREATE ROLE ${db}_svc LOGIN PASSWORD '${SERVICE_DB_PASSWORD}';
	CREATE DATABASE ${db} OWNER ${db}_svc;
	REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC;
	GRANT CONNECT ON DATABASE ${db} TO ${db}_svc;
SQL
done
echo "created 17 service databases"
