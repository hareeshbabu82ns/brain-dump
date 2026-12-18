#!/bin/sh
# HTTPS for the web app on your LAN, so phones can use the microphone (browsers only allow it
# on https:// or localhost).
#
#   deploy/make-local-cert.sh [extra-name-or-ip ...]
#
# Makes a local certificate authority once (deploy/certs/ca/, its key never leaves this machine),
# then a certificate for this machine's .local name, localhost and its LAN addresses
# (deploy/certs/web/, which the web container reads). Run it again when the machine's address
# changes, then restart the web container.
#
# The authority is name-constrained: it can only vouch for localhost, *.local and private IP
# addresses, so trusting it on a phone does not let it impersonate any real website.
set -e
cd "$(dirname "$0")"
CA=certs/ca
OUT=certs/web
mkdir -p "$CA" "$OUT"
HOST=$(scutil --get LocalHostName 2>/dev/null || hostname -s)

if [ ! -f "$CA/ca.key" ]; then
    echo "Making a local certificate authority in deploy/$CA/ ..."
    cat > "$CA/ca.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ca
prompt = no
[dn]
CN = Brain dump local CA ($HOST)
[ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, @nc
[nc]
permitted;DNS.1 = localhost
permitted;DNS.2 = local
permitted;IP.1 = 127.0.0.0/255.0.0.0
permitted;IP.2 = 10.0.0.0/255.0.0.0
permitted;IP.3 = 172.16.0.0/255.240.0.0
permitted;IP.4 = 192.168.0.0/255.255.0.0
permitted;IP.5 = 100.64.0.0/255.192.0.0
EOF
    (umask 077; openssl genrsa -out "$CA/ca.key" 2048 2>/dev/null)
    openssl req -x509 -new -key "$CA/ca.key" -days 3650 -sha256 -config "$CA/ca.cnf" -out "$CA/ca.crt"
fi

# Names and addresses for this machine.
SAN="DNS:localhost,DNS:$HOST.local,IP:127.0.0.1"
for ip in $(ifconfig 2>/dev/null | awk '/inet / && $2 != "127.0.0.1" {print $2}'); do
    SAN="$SAN,IP:$ip"
done
for extra in "$@"; do
    case "$extra" in
        *[!0-9.]*) SAN="$SAN,DNS:$extra" ;;
        *) SAN="$SAN,IP:$extra" ;;
    esac
done

cat > "$OUT/web.cnf" <<EOF
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = $SAN
EOF
(umask 077; openssl genrsa -out "$OUT/key.pem" 2048 2>/dev/null)
openssl req -new -key "$OUT/key.pem" -subj "/CN=$HOST.local" -out "$OUT/web.csr"
# 397 days: Apple devices refuse server certificates valid for longer.
openssl x509 -req -in "$OUT/web.csr" -CA "$CA/ca.crt" -CAkey "$CA/ca.key" -CAcreateserial \
    -days 397 -sha256 -extfile "$OUT/web.cnf" -out "$OUT/cert.pem" 2>/dev/null
cp "$CA/ca.crt" "$OUT/ca.crt"   # served at /ca.crt so a phone can install it
rm -f "$OUT/web.csr"
openssl verify -CAfile "$CA/ca.crt" "$OUT/cert.pem" >/dev/null

echo "Certificate for: $(echo "$SAN" | sed 's/DNS://g; s/IP://g; s/,/, /g')"
echo "Next: trust deploy/$CA/ca.crt on each phone or tablet once (see README), then start the stack"
echo "with deploy/docker-compose.https.yml and open https://$HOST.local:\${WEB_HTTPS_PORT:-3443}"
