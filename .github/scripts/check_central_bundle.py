"""Validate the exact candidate with isolated example addresses and no live mounts."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from central_compare import package


def run(*args):
    subprocess.run(args, check=True, timeout=120)


def validate(commit):
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp) / "candidate"
        package(commit, folder)
        root = folder / "central"
        for name in ("nginx.conf", "prometheus.yml", "compose.override.yml"):
            path = root / name
            text = path.read_text()
            for i, role in enumerate(("CENTRAL", "MCP", "DEV", "PROD", "DEV_DB", "PROD_DB"), 1):
                text = text.replace("@" + role + "@", f"192.0.2.{i}")
            if re.search(r"@[A-Z_]+@|10[.]0[.]|10[.]84[.]", text):
                raise ValueError("Unresolved host")
            path.write_text(text)
        for name, variable, count in [("postgres", "db", 18), ("host-overview", "server", 13)]:
            dashboard = json.loads((root / (name + ".json")).read_text())
            queries = [t["expr"] for p in dashboard["panels"] for t in p["targets"]]
            if len(queries) < count or not all("${" + variable + ":regex}" in q for q in queries):
                raise ValueError("Missing dashboard filter")
        if (root / "rules.yml").read_text().count("alert: ExpectedTargetMissing") != 6:
            raise ValueError("Missing target rules")
        if "var-db=${environment}-db" not in (root / "backend-overview.json").read_text():
            raise ValueError("Missing PostgreSQL link")
        (root / "discord/central_discord_webhook").write_text("https://example.invalid/test")
        (root / ".env").write_text("GRAFANA_ADMIN_PASSWORD=unused-test-value\n")
        config = json.loads(subprocess.check_output([
            "docker", "compose", "-f", str(root / "compose.yml"), "-f",
            str(root / "compose.override.yml"), "config", "--format", "json"]))
        services = config["services"]
        mounts = {v["target"]: v for v in services["grafana"]["volumes"]}
        db = mounts["/etc/grafana/provisioning/dashboards/json/postgres.json"]
        if not db["read_only"] or Path(db["source"]).resolve() != (root / "postgres.json").resolve():
            raise ValueError("Invalid PostgreSQL dashboard mount")
        if set(services) != {"gateway", "grafana", "prometheus", "alertmanager", "loki", "node-exporter"}:
            raise ValueError("Unexpected service")
        base = ("docker", "run", "--rm", "--network", "none")
        run(*base, "-v", f"{root}:/etc/prometheus:ro", "--entrypoint", "/bin/promtool",
            "prom/prometheus:v3.14.0", "check", "config", "--lint-fatal", "/etc/prometheus/prometheus.yml")
        run(*base, "-v", f"{root}/nginx.conf:/etc/nginx/conf.d/default.conf:ro",
            "--entrypoint", "nginx", "nginx:1.27-alpine", "-t")
        run(*base, "-v", f"{root}/discord:/run/secrets:ro", "--entrypoint", "/bin/amtool",
            "prom/alertmanager:v0.34.1", "check-config", "/run/secrets/alertmanager.yml")


if __name__ == "__main__":
    validate(sys.argv[1])
