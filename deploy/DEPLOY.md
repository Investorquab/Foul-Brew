# Deploying Foul Brew on a VPS

One server runs two things:
- the **web app**, static files that Caddy serves over HTTPS;
- the **relayer**, a Node service holding three sets of keys:
  - the relayer key, which sends anonymous proofs;
  - four house-bot keys;
  - the sponsor key, which funds no-wallet seats.

The relayer listens only on `127.0.0.1`, and Caddy puts it behind HTTPS.

The game realm is already on the onyx-1 testnet. Nothing here deploys to the chain.

## Requirements
- Ubuntu 22.04 or 24.04 (other Linux works with small changes); 2 GB RAM recommended, because the bots make proofs.
- Two DNS names pointing at the server, for example `foulbrew.example.com` (app) and `relay.foulbrew.example.com` (relayer).
- Ports 80 and 443 open.

## Steps

```bash
# 1. Packages: Node 22, Caddy, git
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git caddy   # Caddy: see caddyserver.com/docs/install if apt has no caddy

# 2. A user with no login shell, and the code
sudo useradd --system --home /opt/foulbrew --shell /usr/sbin/nologin foulbrew
sudo git clone https://github.com/Investorquab/foul-brew /opt/foulbrew
cd /opt/foulbrew
sha256sum -c zk/SHA256SUMS   # the proving files match the deployed realm (run from the repo root)
(cd circuits && sudo npm ci --omit=dev) && (cd apps/relayer && sudo npm ci --omit=dev)
sudo chown -R foulbrew:foulbrew /opt/foulbrew

# 3. Keys, made on this server. Only addresses are printed.
sudo install -d -o foulbrew -g foulbrew -m 700 /etc/foulbrew/keys /var/lib/foulbrew
cd /opt/foulbrew/apps/relayer
sudo -u foulbrew node scripts/newkey.mjs /etc/foulbrew/keys/relayer.json
sudo -u foulbrew node scripts/newkey.mjs /etc/foulbrew/keys/bots.json 4
sudo -u foulbrew node scripts/newkey.mjs /etc/foulbrew/keys/sponsor.json
# Fund these addresses with testnet GNOT before starting:
#   relayer 20, each bot 10, sponsor 30 (about 1 GNOT per no-wallet game).

# 4. Settings and the service
sudo cp deploy/relayer.env.example /etc/foulbrew/relayer.env      # then set APP_DOMAIN
sudo chown root:foulbrew /etc/foulbrew/relayer.env && sudo chmod 640 /etc/foulbrew/relayer.env
sudo cp deploy/foulbrew-relayer.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now foulbrew-relayer
curl -s http://127.0.0.1:8787/v1/health

# 5. The web app
cd /opt/foulbrew/apps/web && sudo -u foulbrew npm ci
sudo -u foulbrew env VITE_RELAYER_URL=https://RELAY_DOMAIN npm run build
sudo install -d /var/www/foulbrew && sudo cp -r dist/. /var/www/foulbrew/

# 6. HTTPS
# On a server with no other sites:
sudo cp deploy/Caddyfile.example /etc/caddy/Caddyfile   # then set APP_DOMAIN and RELAY_DOMAIN
# If Caddy already serves other sites, do not overwrite its Caddyfile. Put the two blocks in their
# own file that the main Caddyfile imports, for example /etc/caddy/conf.d/foulbrew.caddy.
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

## Updating
```bash
cd /opt/foulbrew && sudo -u foulbrew git pull
(cd apps/relayer && sudo -u foulbrew npm ci --omit=dev) && sudo systemctl restart foulbrew-relayer
# rebuild the web app as in step 5
```

## Watching it
- `journalctl -u foulbrew-relayer -f` shows each relayed proof, house table and funded burner.
- `GET /v1/health` lists the relayer, sponsor and bot addresses. Keep their balances topped up.

## What must never leave the server
`/etc/foulbrew/keys/*.json` hold recovery phrases. Never print them, copy them into chat, or commit them. If one leaks, make a new key, move the funds and update the file.
