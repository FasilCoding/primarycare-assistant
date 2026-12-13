# Deploying to a Google Compute Engine e2-micro (Debian)

Deploys happen only when you click **Actions → Deploy → Run workflow** in GitHub, from the `main` branch.
Pushing code never deploys. Each run tests the code, uploads it to the VM, restarts the app, checks that it
is healthy, and rolls back to the previous release if it isn't.

The app runs at **https://34-56-20-187.sslip.io** behind Caddy, which gets the HTTPS certificate automatically.

## One-time setup

### 1. Create the VM
In Google Cloud Console → Compute Engine → Create instance:
- Machine type **e2-micro**, boot disk **Debian 12**, 20–30 GB standard disk.
- Under Firewall, tick **Allow HTTP traffic** and **Allow HTTPS traffic**.
- Reserve a static external IP (VPC network → IP addresses) so the address doesn't change.

### 2. Point the domain at the VM
No domain yet: use the free name `<ip-with-dashes>.sslip.io` (for 34.56.20.187 that is `34-56-20-187.sslip.io`), which always points at that IP. With your own domain later, add an **A record** for it pointing at the VM IP, change `BASE_URL` in `/etc/intake/intake.env` and the name in `/etc/caddy/Caddyfile`, then restart both services.

### 3. Make a deploy key (on your computer)
```powershell
ssh-keygen -t ed25519 -f "$HOME\.ssh\icare_deploy" -C github-deploy -N '""'
```
This makes `icare_deploy` (private, goes to GitHub) and `icare_deploy.pub` (public, goes to the VM).

### 4. Run the setup script on the VM
Copy the script up and run it (replace `icare-vm` and the zone with yours):
```powershell
gcloud compute scp deploy/setup-vm.sh icare-vm:~ --zone us-central1-a
gcloud compute ssh icare-vm --zone us-central1-a
```
Then, on the VM, paste the contents of `icare_deploy.pub` in place of the key:
```bash
sudo bash setup-vm.sh 34-56-20-187.sslip.io "ssh-ed25519 AAAA... github-deploy"
```
It adds swap, installs Node.js 22 and Caddy, creates the `intake` (runs the app) and `deploy` (used by GitHub)
users, writes `/etc/intake/intake.env` with generated secrets, and sets up the service and HTTPS site.

Then add your settings (AI key and so on):
```bash
sudo nano /etc/intake/intake.env
```
Back up `TOKEN_PEPPER` and `FIELD_ENCRYPTION_KEY` somewhere safe. If `FIELD_ENCRYPTION_KEY` is lost or changed,
encrypted data can't be read.

> If the project has **OS Login** turned on, the VM ignores the `deploy` user's SSH key. Either turn OS Login off
> for this VM (metadata `enable-oslogin=FALSE`) or give a service account OS Login access instead.

### 5. Add the GitHub settings
Repository → Settings → Secrets and variables → Actions:

| Kind | Name | Value |
|---|---|---|
| Secret | `VM_SSH_KEY` | the whole contents of the private `icare_deploy` file |
| Secret | `VM_KNOWN_HOSTS` | the output of `ssh-keyscan -t ed25519 <VM external IP>` |
| Variable | `VM_HOST` | the VM's external IP |
| Variable | `APP_URL` | `https://34-56-20-187.sslip.io` |

Optional: Settings → Environments → **production** → add yourself as a required reviewer, so every deploy waits
for an extra approval click.

## Deploying
Actions → **Deploy** → **Run workflow** → branch `main` → **Run workflow**.
Tick *Skip the tests* only for an emergency fix.

After the first deploy, get the one-time platform admin token from the log and open `/platform/`:
```bash
sudo journalctl -u intake | grep -i -A2 bootstrap
```

## Useful commands on the VM
```bash
sudo systemctl status intake          # is it running?
sudo journalctl -u intake -f          # live log
sudo systemctl restart intake         # after editing /etc/intake/intake.env
ls /opt/intake/releases               # last 3 releases; /opt/intake/current points at the live one
```
Data lives in `/opt/intake/data` (embedded PGlite database). Back it up, for example with a scheduled disk snapshot
in Google Cloud.

## Before real patients
- The free Gemini tier is for synthetic data only. Real patient data needs a paid AI plan with a BAA, and a
  Google Cloud BAA for the VM.
- Production sends no texts until Twilio is configured (`SMS_PROVIDER=twilio` and its keys), and billing is off
  until Stripe is configured.
- An e2-micro (1 GB RAM, shared CPU) suits a pilot. For more practices, move to a larger VM or Cloud SQL
  (`DATABASE_URL`).
