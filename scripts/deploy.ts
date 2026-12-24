import { artifacts, ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

const SEPOLIA_CHAIN_ID = 11155111n;

async function main() {
  const connectedNetwork = await ethers.provider.getNetwork();
  if (network.name !== "sepolia" || connectedNetwork.chainId !== SEPOLIA_CHAIN_ID) {
    throw new Error(
      `Refusing deployment: expected Sepolia (chain ID ${SEPOLIA_CHAIN_ID}), connected to ${network.name} (chain ID ${connectedNetwork.chainId})`,
    );
  }

  const [deployer] = await ethers.getSigners();
  console.log("Deploying with account:", deployer.address);

  const factory = await ethers.getContractFactory("PropertyProof");
  const contract = await factory.deploy();
  await contract.waitForDeployment();

  const address = await contract.getAddress();
  console.log("PropertyProof deployed to:", address);

  const artifact = await artifacts.readArtifact("PropertyProof");
  const runtimeBytecode = await ethers.provider.getCode(address);
  if (!runtimeBytecode || runtimeBytecode === "0x") {
    throw new Error(`No runtime bytecode found at deployed address ${address}`);
  }
  const runtimeBytecodeHash = ethers.keccak256(runtimeBytecode);
  if (runtimeBytecodeHash !== ethers.keccak256(artifact.deployedBytecode)) {
    throw new Error("Deployed runtime bytecode does not match the compiled PropertyProof artifact");
  }
  const out = {
    address,
    expectedAddress: address,
    abi: artifact.abi,
    runtimeBytecodeHash,
    runtimeBytecodeLength: (runtimeBytecode.length - 2) / 2,
    chainId: Number(connectedNetwork.chainId),
    network: network.name,
  };

  const outDir = path.join(__dirname, "..", "frontend", "src", "assets");
  if (fs.existsSync(path.join(__dirname, "..", "frontend"))) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "PropertyProof.json"), JSON.stringify(out, null, 2));
    console.log("Wrote contract metadata to frontend/src/assets/PropertyProof.json");
  } else {
    console.log("(frontend/ not found yet — skipped writing ABI to Angular assets)");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
