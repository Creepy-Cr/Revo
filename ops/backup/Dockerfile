# Nightly database backup, run as a Railway cron service. See README.md.
FROM postgres:17-alpine
RUN apk add --no-cache curl
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 755 /usr/local/bin/backup.sh
USER postgres
ENTRYPOINT ["/usr/local/bin/backup.sh"]
