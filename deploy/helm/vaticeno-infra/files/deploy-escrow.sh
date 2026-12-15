#!/bin/sh
# Escrow v2 on the local chain (spec 012 T1234) from up.sh's forge build. Anvil accounts 0/1/2: deployer, oracle,
# guardian; deployer nonces 0 and 1 fix the token and escrow addresses the values name. A rerun changes nothing.
set -eu
RPC="${RPC_URL:-http://anvil:8545}"
BYTECODE="${BYTECODE_DIR:-/bytecode}"
DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
ORACLE=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
GUARDIAN=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
TOKEN=0x5FbDB2315678afecb367f032d93F642f64180aa3
ESCROW=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512
USDC=1000000

until cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; do sleep 2; done
if [ "$(cast code "$ESCROW" --rpc-url "$RPC")" != "0x" ]; then
  echo "escrow already at $ESCROW"
  exit 0
fi
# A run that stopped after the token resumes at the escrow; any other history moves the addresses.
case "$(cast nonce "$DEPLOYER" --rpc-url "$RPC")" in
  0) cast send --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --create "$(cat "$BYTECODE/TestUsdc.bin")" >/dev/null ;;
  1) [ "$(cast code "$TOKEN" --rpc-url "$RPC")" != "0x" ] || { echo "nonce 1 but no token at $TOKEN" >&2; exit 1; } ;;
  *) echo "the deployer has sent before: the escrow would not be at $ESCROW" >&2; exit 1 ;;
esac
# docs/decisions/007-escrow-v2.md's numbers, as contracts/script/DeployV2.s.sol deploys them.
cast send --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --create "$(cat "$BYTECODE/EscrowV2.bin")" \
  "constructor((address,address,address,address,uint16,uint64,uint64,uint64,uint64,uint128,uint128,uint128,uint128))" \
  "($TOKEN,$ORACLE,$GUARDIAN,$DEPLOYER,0,259200,1209600,86400,604800,$((USDC / 100)),$((1000 * USDC)),$((10000 * USDC)),$((50000 * USDC)))" \
  >/dev/null
[ "$(cast code "$ESCROW" --rpc-url "$RPC")" != "0x" ] || { echo "no escrow at $ESCROW" >&2; exit 1; }
echo "escrow v2 at $ESCROW, token $TOKEN, chain $(cast chain-id --rpc-url "$RPC")"
