// Railway settings for the Order Tracker project (replaces railway.json, which Railway stopped reading
// on 2027-01-01). Railway does NOT read this folder during a deploy: the settings live on the service
// itself; this file is how they were put there and how to change them:
//
//   railway config plan     preview only, changes nothing
//   railway config apply    writes the changes AND starts a new deployment of the changed service
//
// (first: `npm install` inside .railway/, and run `railway` directly — wrapped in `timeout` the SDK's
// version check fails.) Keep every resource the project has in this file — an apply deletes what is
// left out (the Postgres database and its volume are listed for exactly that reason). Variables are not
// managed here ("managed: false"): they stay in Railway.
import { defineRailway, postgres, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const Postgres = postgres("Postgres", { region: "europe-west4-drams3a", volume: { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, backupSchedules: ["DAILY"], region: "europe-west4-drams3a", sizeMB: 50000 } });
  Postgres.deploy = { multiRegionConfig: { "europe-west4-drams3a": { numReplicas: 1 } } };
  Postgres.networking = { privateNetworkEndpoint: "postgres", tcpProxies: { "5432": {} } };
  const postgresVolumeFAov = volume("postgres-volume-FAov", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "europe-west4-drams3a", sizeMB: 50000 });
  const orderTracker = service("order-tracker", {
    // Was in railway.json until Railway stopped reading it (2027-01-01): builder, build command,
    // start command, restart policy.
    build: { buildEnvironment: "V3", builder: "NIXPACKS", buildCommand: "npm run build" },
    start: "npm run start",
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 5 },
    replicas: { "us-east4-eqdc4a": 1 },
  });

  return project("order-tracker", {
    variables: { managed: false },
    resources: [orderTracker, Postgres, postgresVolumeFAov],
  });
});
