// @ts-check
import { appRoot } from "@prisma/composer";
import { rawPostgres } from "@prisma/composer-prisma-cloud";
import propertyProofBackendService from "./backend/service.mjs";

export default appRoot("classy-salmon-pup", ({ provision }) => {
  const db = provision(rawPostgres({ name: "db" }));
  provision(propertyProofBackendService, { id: "propertyproofbackend", deps: { db } });
});
