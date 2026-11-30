# Design note: public on-chain lane records

- **Status**: Proposed. No contract code exists, and none should be written until
  the open questions at the end are answered.
- **Issue**: [#643](https://github.com/corridor-in-a-box/corridor-in-a-box/issues/643)
- **Design reference**: [RFC 0004 §4b](rfcs/0004-smart-router.md#4b-lane-check-which-receivers-accept-this-sender)

## What a lane record is

A public statement that one receiving anchor accepts payments from one sending
account in one asset:

> `anchor.example` accepts sender account `G…` for `USDC:G…`, until ledger N.

Today a business learns this privately, with a [lane check](route-planner.md)
run with its own key. A public record would let a business find open lanes
without probing every receiver, and let a new sender see which receivers are
already open to others.

It stays a **hint**. It never replaces the lane check, the registry attestation
or the pre-settle gate, and it never forces a lane open.

## Who has to agree

Both sides. RFC 0004 asks for receiver opt-in, but a record names the sender
too, and publishing it exposes the sender's partnership just as much. So a record
needs:

1. the **receiver's** signature, proving control of its domain's signing key; and
2. the **sender account's** Soroban authorisation.

Either side alone can revoke.

## Proving control of a domain

A contract cannot fetch a `stellar.toml`, so the chain has to learn which key
belongs to which domain from someone who can. The registry already trusts an
attester for facts read from that file, but it stores only the file's hash, not
the `SIGNING_KEY` in it.

**Proposed:** the attester also records each domain's `SIGNING_KEY`, in a new
append-only registry entry (as `put_receive` was added, so no existing record
changes shape). The lane contract reads it with a cross-contract call and
verifies a detached ed25519 signature from that key.

A detached signature rather than `require_auth` on the key's account: SEP-1 does
not require `SIGNING_KEY` to be a funded account, and account authorisation needs
one to exist. It also lets the receiver sign offline and anyone submit.

The signed message binds every field, so it cannot be replayed elsewhere:

```text
"corridor-lane-v1" || network id || contract id || action (grant | revoke)
  || domain || sender account || asset code || asset issuer
  || expires_ledger || nonce
```

`nonce` is stored per (domain, sender, asset) and must increase.

**What this trusts.** The attester can bind a false key to a domain and then
forge that receiver's records. That is the same trust the registry places in it
today, now with more at stake, so [multiple attesters](registry-quorum.md) should
come first. The attestation is verifiable by anyone: fetch the toml and compare
its hash and key.

## Contract sketch

A separate contract, so a flaw in it cannot touch attestations. Interface only:

```rust
pub struct LaneRecord {
    pub domain: String,        // receiver home domain, canonical
    pub sender: Address,       // sending account
    pub asset_code: String,
    pub asset_issuer: Address,
    pub signing_key: BytesN<32>, // the key that signed, for rotation checks
    pub granted_ledger: u32,
    pub expires_ledger: u32,   // at most 90 days after granted_ledger
    pub nonce: u64,
}

// sender.require_auth(), plus the receiver's signature over the message above.
fn grant(env, record: LaneRecord, signature: BytesN<64>);

// The receiver, by signature; or the sender, by require_auth.
fn revoke_by_receiver(env, domain, sender, asset_code, asset_issuer, nonce, signature);
fn revoke_by_sender(env, domain, sender, asset_code, asset_issuer);

// None when absent, expired, revoked, or signed by a key the domain no longer has.
fn get(env, domain, sender, asset_code, asset_issuer) -> Option<LaneRecord>;
```

There is deliberately **no listing function**. A reader asks about a pair it
already knows. This does not hide records, since ledger data and events are
public, but the contract does not hand out a partner directory itself.

## Revocation and expiry

- **Expiry is mandatory**, 90 days at most. An abandoned partnership disappears
  without anyone acting.
- **Revocation** by either side takes effect at once and bumps the nonce, so the
  old grant cannot be replayed.
- **Key rotation** voids every record signed by the old key: `get` compares
  `signing_key` with the registry's current one. This also contains a leaked key
  once the receiver publishes a new one and the attester reads it.
- **Domain loses attestation:** the planner already drops it
  ([RFC 0004](rfcs/0004-smart-router.md)); a lane record cannot override that.
- Revocation does **not** erase history. The grant stays visible in past ledgers
  and events for good.

## The privacy trade-off

| What becomes public                    | Why it matters                                       |
| :------------------------------------- | :--------------------------------------------------- |
| Which businesses a receiver accepts    | Competitors learn its client list                    |
| Which receivers a sender uses          | Competitors learn its routes and markets             |
| When a partnership started and ended   | A revocation can read as a dispute or a failed check |
| Payments, joined to the sender account | Already public on Stellar, but now labelled          |

Options considered:

- **Plain records** (the sketch above). Useful and verifiable, fully public.
- **Hashed sender with a shared salt.** A reader needs the salt, shared off
  chain. This hides the pairing only until one salt leaks, and payments on chain
  still link the accounts. It also defeats discovery, the main reason to publish.
- **Off-chain signed statements**, exchanged directly or hosted by the receiver.
  The same proof of domain control with no permanent public record. It needs no
  contract at all.

**Recommendation:** do not build the contract yet. Keep v1 private, and if a
receiver asks to publish acceptance, start with the signed statement off chain:
it uses the same message format and can later be submitted on chain unchanged.
Build the contract only once at least one receiver and one sender both want a
public record knowing it is permanent.

## Review against the threat model

Checked against [`threat-model.md`](threat-model.md):

| Threat model item                             | Effect of lane records                                                                                                            |
| :-------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------- |
| §1.1 Signing key                              | The receiver's `SIGNING_KEY` gains a new power. A leak lets a thief grant lanes, though not without a sender's own authorisation. |
| §1.4 Registry integrity                       | The attester now vouches for keys as well as capabilities; a bad attester can forge receiver consent.                             |
| §3.4 Manual override forces a lane open       | Unchanged rule: lane state is not evidence about the anchor, and evidence is filtered first.                                      |
| §3.4 A stale "open"                           | Bounded by expiry and revocation; the receiver still decides when the transaction is opened, before funds move.                   |
| §3.4 Lane records show who partners with whom | Not removed by any on-chain option. Reduced only by dual consent, expiry and having no listing function.                          |
| §3.5 Attester to registry                     | The new key entry needs the same authorisation, cooldown and canonical-domain checks as other writes.                             |
| Replay                                        | Message binds network, contract, action and a rising nonce.                                                                       |
| Denial of service and storage cost            | Only a pair with both authorisations can write; entries expire.                                                                   |

## Open questions

1. Is any receiver actually willing to publish? None has been asked.
2. Should the signing-key entry wait for attester quorum
   ([#244](https://github.com/corridor-in-a-box/corridor-in-a-box/issues/244))?
3. Is a record per asset right, or per domain and sender with a list of assets?
4. Who pays the rent and fees: the sender, who benefits, or the receiver?
