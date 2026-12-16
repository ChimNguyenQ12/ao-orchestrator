---
name: server-health-check
description: Read-only health and readiness check of Linux servers over SSH (in Agent Orchestrator through ao-ssh) — OS, CPU/RAM, disks/LVM, network, DNS/NTP, services, failed units, logs, security baseline, container/Kubernetes prerequisites — reported as one comparable table per host. Use before installing software, during incidents, or to audit a group of servers.
license: MIT
---

# Server health check (read-only)

Goal: an accurate picture of each server without changing anything. Every command below is read-only.

## How to run commands

- In Agent Orchestrator with approvals on, use `ao-ssh <alias> '<commands>'`. Batch the read-only checks of one host into **one** call (separate them with `;`) so they run without waiting for approval. Never mix a changing command into the batch.
- Quote the remote part with single quotes. On Windows hosts that run PowerShell locally, avoid `$(...)` outside single quotes — it would be expanded on the local machine.
- Use `sudo -n` only (never prompt for a password). If it fails, record "sudo needs a password" and continue without it.
- Hosts that cannot be reached: record the exact SSH error (host key, auth, timeout) and move on; do not try to bypass host-key checks.

## Check batches

**1. Identity & OS**
`hostname; hostname -f; cat /etc/os-release | head -4; uname -r; uptime; timedatectl 2>/dev/null | head -6`

**2. Capacity**
`nproc; free -m; df -hT -x tmpfs -x devtmpfs; lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT; swapon --show`
LVM (if used): `sudo -n vgs; sudo -n lvs; sudo -n pvs`

**3. Network & name resolution**
`ip -4 -br addr; ip route; cat /etc/resolv.conf | grep -v '^#'; ss -tlnp 2>/dev/null | head -40`
Reachability to a dependency (no install needed): `timeout 3 bash -c '</dev/tcp/HOST/PORT' && echo open || echo closed`

**4. Services & errors**
`systemctl is-system-running; systemctl --failed --no-pager; journalctl -p err -n 30 --no-pager 2>/dev/null; dmesg -T 2>/dev/null | tail -20`

**5. Security baseline**
`sudo -n -l 2>&1 | head -5; sudo -n ufw status 2>/dev/null; sudo -n nft list ruleset 2>/dev/null | head -40; sudo -n iptables -S 2>/dev/null | head -20; systemctl is-active apparmor 2>/dev/null; getenforce 2>/dev/null; last -n 5`

**6. Containers / Kubernetes prerequisites (only when relevant)**
`lsmod | grep -E 'br_netfilter|overlay'; sysctl net.ipv4.ip_forward net.bridge.bridge-nf-call-iptables 2>/dev/null; systemctl is-active containerd docker kubelet rke2-server rke2-agent 2>/dev/null; ls -ld /var/lib/rancher /etc/rancher 2>/dev/null`

## Interpreting

- Disk: warn at ≥ 80 % used, critical at ≥ 90 %; note free space in the volume group (`VFree`) separately from the filesystem.
- Memory: compare `available`, not `free`. Swap on is a blocker for Kubernetes (kubelet) unless explicitly configured.
- `systemctl is-system-running` = `degraded` means at least one failed unit: name it from `systemctl --failed`.
- Time: unsynchronised clocks break TLS and clusters — flag `System clock synchronized: no`.

## Report format

1. One row per host:

| Host | OS / kernel | CPU / RAM | Root fs (used / size) | Swap | Failed units | Notable errors | Verdict |
|---|---|---|---|---|---|---|---|

Verdict: `OK`, `WARN: <reason>` or `BLOCKER: <reason>`.

2. Below the table: differences between hosts that should be identical, blockers for the planned work, and the exact read-only command that produced each finding.
3. Never state a value you did not see in the output; write `not checked` or `unreachable` instead.
