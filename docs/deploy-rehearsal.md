# Testnet rehearsal of `pnpm deploy:registry` (#696)

Run on 2026-11-30 against Stellar testnet. These are throwaway contracts: they
are **not** the registry in `contracts/deployments.json` and nothing reads them.

The admin was a new 2-of-3 multisig account:
`GBARGD7TRR5SNIRPQ3HHHF3DJYM4LCUHIKO5N35IEQIKFGCBLPWNHHPN`, thresholds 2/2/2.
Each step was built by the script, signed with `stellar tx sign` by the admin key
and then by `signer-b`, and sent with `--send`.

| Contract | Id                                                                                                                                                                      |
| :------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Registry | [`CD3YYGRTGD5DEWOLOTSOIBKKGQ2XAXLTIT36UIEVBIU6YYYIADWYVXAV`](https://stellar.expert/explorer/testnet/contract/CD3YYGRTGD5DEWOLOTSOIBKKGQ2XAXLTIT36UIEVBIU6YYYIADWYVXAV) |
| Attester | [`CCF3VGPL7DISC7BAQUG2GACKFCOR7RHARUBWMHJA3ZR56KPK2WGJ4RTG`](https://stellar.expert/explorer/testnet/contract/CCF3VGPL7DISC7BAQUG2GACKFCOR7RHARUBWMHJA3ZR56KPK2WGJ4RTG) |

| Step              | Transaction                                                                                                                                                                       | Ledger  |
| :---------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------ |
| `upload-registry` | [`0e9517f355d5b65813a03d5c9233839dfeb8c1c73a1d727d78f54b50f2244164`](https://stellar.expert/explorer/testnet/tx/0e9517f355d5b65813a03d5c9233839dfeb8c1c73a1d727d78f54b50f2244164) | 6006630 |
| `upload-attester` | [`097dfaaedd64599cbe9ecd5060290785a048bc00c1fd02dcc3cb81041e3ffa0f`](https://stellar.expert/explorer/testnet/tx/097dfaaedd64599cbe9ecd5060290785a048bc00c1fd02dcc3cb81041e3ffa0f) | 6006639 |
| `deploy-registry` | [`3024ae4ed163bcbf0451f0b9cf64da69641d7af27918d36b7c0cf2cf242a1840`](https://stellar.expert/explorer/testnet/tx/3024ae4ed163bcbf0451f0b9cf64da69641d7af27918d36b7c0cf2cf242a1840) | 6006649 |
| `deploy-attester` | [`bbf7bebe1dba2ceff0033b4e33602a126dacce4b6f3945f5dc38d81ab40ef67e`](https://stellar.expert/explorer/testnet/tx/bbf7bebe1dba2ceff0033b4e33602a126dacce4b6f3945f5dc38d81ab40ef67e) | 6006658 |
| `set-attester`    | [`31153734daadf37e42a75a75ea99246d83dfa604e1e46647c9d172a74f90e9b5`](https://stellar.expert/explorer/testnet/tx/31153734daadf37e42a75a75ea99246d83dfa604e1e46647c9d172a74f90e9b5) | 6006669 |
| `add-attester`    | [`b0303f8cc4ad5326efeef57e8772d5d3125d67c70cbd6b3e7b6e1dd5280201af`](https://stellar.expert/explorer/testnet/tx/b0303f8cc4ad5326efeef57e8772d5d3125d67c70cbd6b3e7b6e1dd5280201af) | 6006680 |

Read back from the chain afterwards: `registry.admin()` and `attester.admin()`
are the multisig account, `registry.attester()` is the attester,
`attester.registry()` is the registry, `attester.min_interval()` is 720 and
`attester.is_attester()` is true for the enrolled key.

## Output

The XDR lines are left out, and the header is shown once. The first attempt to
send with one signature was refused by the network, but the script's error
message crashed; it was fixed, and the line shown for it is from sending a
one-signature transaction again after the fix.

```text
$ pnpm deploy:registry ...
network   testnet (label rehearsal-696)
admin     GBARGD7TRR5SNIRPQ3HHHF3DJYM4LCUHIKO5N35IEQIKFGCBLPWNHHPN
registry  CD3YYGRTGD5DEWOLOTSOIBKKGQ2XAXLTIT36UIEVBIU6YYYIADWYVXAV
attester  CCF3VGPL7DISC7BAQUG2GACKFCOR7RHARUBWMHJA3ZR56KPK2WGJ4RTG
wasm      registry 2e158d118b02f89d3bbae06f1da9a5f2e7a4935fc6f07f4f4b516d0405cedf04
          attester e77a15cb2ee0c161e1fe43e5861bdede1a59f3368dbd19d71c30806fbc6a5455
remaining upload-registry, upload-attester, deploy-registry, deploy-attester, set-attester, add-attester
1. upload-registry: simulation ok (resource fee 24688110)
2. upload-attester: simulation ok (resource fee 16989678)
3. deploy-registry: not simulated, the registry wasm is not uploaded yet
4. deploy-attester: not simulated, the attester wasm is not uploaded yet
5. set-attester: not simulated, the registry is not deployed yet
6. add-attester: not simulated, the attester is not deployed yet
Dry run: nothing was signed or sent.
$ pnpm deploy:registry ... --build
remaining upload-registry, upload-attester, deploy-registry, deploy-attester, set-attester, add-attester
next step: upload-registry
# one signature of the 2 required was refused (message below)
$ pnpm deploy:registry ... --send ./once.xdr
✗ not accepted (ERROR: "tx_bad_auth"). Signed by enough signers?
# signed by admin and signer-b
$ pnpm deploy:registry ... --send ./twice.xdr
transaction 0e9517f355d5b65813a03d5c9233839dfeb8c1c73a1d727d78f54b50f2244164 succeeded in ledger 6006630
remaining upload-attester, deploy-registry, deploy-attester, set-attester, add-attester
$ pnpm deploy:registry ... --build
remaining upload-attester, deploy-registry, deploy-attester, set-attester, add-attester
next step: upload-attester
# signed by admin and signer-b
$ pnpm deploy:registry ... --send ./twice.xdr
transaction 097dfaaedd64599cbe9ecd5060290785a048bc00c1fd02dcc3cb81041e3ffa0f succeeded in ledger 6006639
remaining deploy-registry, deploy-attester, set-attester, add-attester
$ pnpm deploy:registry ... --build
remaining deploy-registry, deploy-attester, set-attester, add-attester
next step: deploy-registry
# signed by admin and signer-b
$ pnpm deploy:registry ... --send ./twice.xdr
transaction 3024ae4ed163bcbf0451f0b9cf64da69641d7af27918d36b7c0cf2cf242a1840 succeeded in ledger 6006649
remaining deploy-attester, set-attester, add-attester
$ pnpm deploy:registry ... --build
remaining deploy-attester, set-attester, add-attester
next step: deploy-attester
# signed by admin and signer-b
$ pnpm deploy:registry ... --send ./twice.xdr
transaction bbf7bebe1dba2ceff0033b4e33602a126dacce4b6f3945f5dc38d81ab40ef67e succeeded in ledger 6006658
remaining set-attester, add-attester
$ pnpm deploy:registry ... --build
remaining set-attester, add-attester
next step: set-attester
# signed by admin and signer-b
$ pnpm deploy:registry ... --send ./twice.xdr
transaction 31153734daadf37e42a75a75ea99246d83dfa604e1e46647c9d172a74f90e9b5 succeeded in ledger 6006669
remaining add-attester
$ pnpm deploy:registry ... --build
remaining add-attester
next step: add-attester
# signed by admin and signer-b
$ pnpm deploy:registry ... --send ./twice.xdr
transaction b0303f8cc4ad5326efeef57e8772d5d3125d67c70cbd6b3e7b6e1dd5280201af succeeded in ledger 6006680
✓ done: both contracts are deployed and linked.
```
