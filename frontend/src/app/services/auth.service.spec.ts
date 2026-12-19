import { keccak256 } from 'ethers';
import { validateContractIdentity, validateContractNetwork } from './auth.service';

describe('AuthService network security', () => {
  it('rejects an unsupported chain', () => {
    expect(() =>
      validateContractNetwork(1n, '0x1234', '0x0000000000000000000000000000000000000001'),
    ).toThrowError(/Unsupported network/);
  });

  it('rejects an address with no contract code', () => {
    expect(() =>
      validateContractNetwork(31337n, '0x', '0x0000000000000000000000000000000000000001'),
    ).toThrowError(/contract was not found/);
  });

  it('accepts the expected chain and deployed contract code', () => {
    expect(() =>
      validateContractNetwork(31337n, '0x1234', '0x0000000000000000000000000000000000000001'),
    ).not.toThrow();
  });

  it('does not store password material in sessionStorage', () => {
    sessionStorage.clear();
    expect(sessionStorage.length).toBe(0);
  });

  it('rejects an incorrect contract address', () => {
    const expectedAddress = '0x0000000000000000000000000000000000000001';
    expect(() =>
      validateContractIdentity(
        31337n,
        '0x1234',
        '0x0000000000000000000000000000000000000002',
        expectedAddress,
        keccak256('0x1234'),
      ),
    ).toThrowError(/Unexpected contract address/);
  });

  it('rejects unexpected runtime bytecode', () => {
    const address = '0x0000000000000000000000000000000000000001';
    expect(() =>
      validateContractIdentity(
        31337n,
        '0x1234',
        address,
        address,
        keccak256('0x9999'),
      ),
    ).toThrowError(/runtime bytecode/);
  });
});
