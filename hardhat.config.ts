import "dotenv/config";
import { extendEnvironment, HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";

const sepoliaRpcUrl = process.env.SEPOLIA_RPC_URL?.trim();
const sepoliaPrivateKey = process.env.SEPOLIA_PRIVATE_KEY?.trim();

extendEnvironment((hre) => {
  if (hre.network.name !== "sepolia") return;
  if (!sepoliaRpcUrl) {
    throw new Error("SEPOLIA_RPC_URL is required when selecting the sepolia network");
  }
  if (!sepoliaPrivateKey) {
    throw new Error("SEPOLIA_PRIVATE_KEY is required when selecting the sepolia network");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(sepoliaPrivateKey)) {
    throw new Error("SEPOLIA_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key");
  }
  try {
    if (new URL(sepoliaRpcUrl).protocol !== "https:") {
      throw new Error();
    }
  } catch {
    throw new Error("SEPOLIA_RPC_URL must be a valid HTTPS URL");
  }
});

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 31337,
    },
    sepolia: {
      url: sepoliaRpcUrl ?? "https://sepolia.invalid",
      chainId: 11155111,
      accounts: sepoliaPrivateKey ? [sepoliaPrivateKey] : [],
    },
  },
};

export default config;
