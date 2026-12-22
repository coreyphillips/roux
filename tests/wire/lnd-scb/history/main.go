// Inspect a stopped, disposable bbolt receiver via stdin. Never open the
// original database with a writable backend. Only emit opening evidence.
package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/btcsuite/btcd/chaincfg"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	"github.com/btcsuite/btcd/wire"
	"github.com/lightningnetwork/lnd/channeldb"
	"github.com/lightningnetwork/lnd/keychain"
	"github.com/lightningnetwork/lnd/kvdb"
	"github.com/lightningnetwork/lnd/lnwire"
)

func initial(c *channeldb.ChannelCommitment) bool {
	return c.CommitHeight == 0 && c.LocalLogIndex == 0 && c.RemoteLogIndex == 0 &&
		c.LocalHtlcIndex == 0 && c.RemoteHtlcIndex == 0 && len(c.Htlcs) == 0 && c.CommitTx != nil
}

// Archive status is checked separately. IsPending is the pre-close flag
// from LND's historical bucket, not the close summary's sweep status.
func unused(c *channeldb.OpenChannel) bool {
	return c.IsPending && c.ShortChannelID.ToUint64() == 0 &&
		c.RemoteNextRevocation == nil && c.TotalMSatSent == 0 && c.TotalMSatReceived == 0 &&
		initial(&c.LocalCommitment) && initial(&c.RemoteCommitment)
}

func inspect(db *channeldb.ChannelStateDB, point *wire.OutPoint) error {
	if _, err := db.FetchChannel(*point); !errors.Is(err, channeldb.ErrChannelNotFound) {
		return errors.New("cannot exclude a current channel")
	}
	c, err := db.FetchHistoricalChannel(point)
	if err != nil {
		return errors.New("missing channel history")
	}
	s, err := db.FetchClosedChannel(point)
	if err != nil {
		return errors.New("missing close summary")
	}
	local, remote := c.LocalChanCfg, c.RemoteChanCfg
	if c.FundingOutpoint != *point || c.ChainHash != *chaincfg.RegressionNetParams.GenesisHash ||
		c.IsInitiator || c.IsZeroConf() || !c.ChanType.HasAnchors() ||
		local.MultiSigKey.Family != keychain.KeyFamilyMultiSig ||
		local.DelayBasePoint.Family != keychain.KeyFamilyDelayBase ||
		c.IdentityPub == nil || remote.MultiSigKey.PubKey == nil || remote.RevocationBasePoint.PubKey == nil {
		return errors.New("unexpected opening")
	}
	// LND clears IsPending when marking a channel open. The archive must
	// contain the two untouched initial commitments and no channel_ready.
	if c.ChanStatus() != channeldb.ChanStatusLocalCloseInitiator || !unused(c) {
		return errors.New("history does not establish an unused pending channel")
	}
	if s.ChanPoint != *point || s.ChainHash != c.ChainHash || s.CloseType != channeldb.FundingCanceled ||
		s.IsPending || s.ShortChanID.ToUint64() != 0 || s.CloseHeight != 0 ||
		s.ClosingTXID != (chainhash.Hash{}) || s.TimeLockedBalance != 0 ||
		s.RemotePub == nil || !s.RemotePub.IsEqual(c.IdentityPub) || s.Capacity != c.Capacity ||
		lnwire.NewMSatFromSatoshis(s.SettledBalance) != c.LocalCommitment.LocalBalance {
		return errors.New("inconsistent funding cancellation")
	}
	var tx bytes.Buffer
	if err := c.LocalCommitment.CommitTx.Serialize(&tx); err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{
		"start":        c.FundingBroadcastHeight,
		"confirmation": c.ConfirmationHeight,
		"depth":        c.NumConfsRequired,
		"balance":      int64(s.SettledBalance),
		"fields": map[string]any{
			"point":              point.String(),
			"provider":           hex.EncodeToString(c.IdentityPub.SerializeCompressed()),
			"capacitySat":        int64(c.Capacity),
			"delay":              local.CsvDelay,
			"fundingIndex":       local.MultiSigKey.Index,
			"delayIndex":         local.DelayBasePoint.Index,
			"providerFundingKey": hex.EncodeToString(remote.MultiSigKey.PubKey.SerializeCompressed()),
			"revocationBase":     hex.EncodeToString(remote.RevocationBasePoint.PubKey.SerializeCompressed()),
			"commitmentHex":      hex.EncodeToString(tx.Bytes()),
			"signature":          hex.EncodeToString(c.LocalCommitment.CommitSig),
		},
	})
}

func run() error {
	if len(os.Args) != 2 {
		return errors.New("expected funding outpoint")
	}
	point, err := wire.NewOutPointFromString(os.Args[1])
	if err != nil || point.Index != 0 || point.String() != os.Args[1] {
		return errors.New("invalid point")
	}
	dir, err := os.MkdirTemp("", "roux-history-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	file, err := os.OpenFile(filepath.Join(dir, "channel.db"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	const limit = 64 << 20
	n, err := io.Copy(file, io.LimitReader(os.Stdin, limit+1))
	if closeErr := file.Close(); err != nil || closeErr != nil || n == 0 || n > limit {
		return errors.New("invalid snapshot")
	}
	backend, err := kvdb.GetBoltBackend(&kvdb.BoltBackendConfig{
		DBPath: dir, DBFileName: "channel.db", NoFreelistSync: true, DBTimeout: time.Second,
	})
	if err != nil {
		return errors.New("unreadable snapshot")
	}
	defer backend.Close()
	db, err := channeldb.CreateWithBackend(backend, channeldb.OptionNoMigration(true))
	if err != nil {
		return errors.New("unsupported snapshot")
	}
	return inspect(db.ChannelStateDB(), point)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
