// @ts-check
import node from "@prisma/composer/node";
import { compute, rawPostgres } from "@prisma/composer-prisma-cloud";

export const db = rawPostgres();

export default compute({
  name: "property-proof-backend",
  deps: { db },
  build: node({ module: import.meta.url, dir: "dist", entry: "server.js", dependencies: "external" }),
});
