// @ts-check
import node from "@prisma/composer/node";
import { compute } from "@prisma/composer-prisma-cloud";

export default compute({
  name: "property-proof-backend",
  deps: {},
  build: node({ module: import.meta.url, dir: "dist", entry: "server.js", dependencies: "external" }),
});
