// Read a single disposable regtest backup using LND's own backup format.
// Input and output are private to the test runner. No private keys or wallet
// files are needed here. Only stock WalletKit can sign for the receiver.
package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/chaincfg"
	"github.com/lightningnetwork/lnd/chanbackup"
	"github.com/lightningnetwork/lnd/keychain"
)

type reader struct{ pub *btcec.PublicKey }

func (r reader) DeriveKey(loc keychain.KeyLocator) (keychain.KeyDescriptor, error) {
	if loc.Family != keychain.KeyFamilyBaseEncryption || loc.Index != 0 {
		return keychain.KeyDescriptor{}, errors.New("unexpected backup key")
	}
	return keychain.KeyDescriptor{KeyLocator: loc, PubKey: r.pub}, nil
}

func (reader) DeriveNextKey(keychain.KeyFamily) (keychain.KeyDescriptor, error) {
	return keychain.KeyDescriptor{}, errors.New("cannot advance wallet keys")
}

func run() error {
	var in struct{ Backup, PublicKey []byte }
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 65536)).Decode(&in); err != nil {
		return err
	}
	pub, err := btcec.ParsePubKey(in.PublicKey)
	if err != nil {
		return err
	}
	var scb chanbackup.Single
	if err := scb.UnpackFromReader(bytes.NewReader(in.Backup), reader{pub}); err != nil {
		return err
	}
	local := scb.LocalChanCfg
	if scb.ChainHash != *chaincfg.RegressionNetParams.GenesisHash ||
		scb.IsInitiator || scb.Version != chanbackup.AnchorsZeroFeeHtlcTxCommitVersion ||
		local.MultiSigKey.Family != keychain.KeyFamilyMultiSig ||
		local.DelayBasePoint.Family != keychain.KeyFamilyDelayBase {
		return errors.New("expected an incoming Bitcoin regtest anchor channel")
	}
	closeData, err := scb.CloseTxInputs.UnwrapOrErr(errors.New("missing close data"))
	if err != nil {
		return err
	}
	var tx bytes.Buffer
	if err := closeData.CommitTx.Serialize(&tx); err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{
		"point":              scb.FundingOutpoint.String(),
		"provider":           hex.EncodeToString(scb.RemoteNodePub.SerializeCompressed()),
		"capacitySat":        int64(scb.Capacity),
		"fundingIndex":       local.MultiSigKey.Index,
		"delayIndex":         local.DelayBasePoint.Index,
		"delay":              local.CsvDelay,
		"providerFundingKey": hex.EncodeToString(scb.RemoteChanCfg.MultiSigKey.PubKey.SerializeCompressed()),
		"revocationBase":     hex.EncodeToString(scb.RemoteChanCfg.RevocationBasePoint.PubKey.SerializeCompressed()),
		"commitmentHex":      hex.EncodeToString(tx.Bytes()),
		"signature":          hex.EncodeToString(closeData.CommitSig),
	})
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
