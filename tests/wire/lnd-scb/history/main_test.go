package main

import (
	"testing"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/wire"
	"github.com/lightningnetwork/lnd/channeldb"
)

func TestUnused(t *testing.T) {
	pending := func() *channeldb.OpenChannel {
		c := &channeldb.OpenChannel{IsPending: true}
		c.LocalCommitment.CommitTx = wire.NewMsgTx(2)
		c.RemoteCommitment.CommitTx = wire.NewMsgTx(2)
		return c
	}
	if !unused(pending()) {
		t.Fatal("rejected an unused pair of commitments")
	}
	for name, mutate := range map[string]func(*channeldb.OpenChannel){
		"opened":             func(c *channeldb.OpenChannel) { c.IsPending = false },
		"short id":           func(c *channeldb.OpenChannel) { c.ShortChannelID.BlockHeight = 1 },
		"channel ready":      func(c *channeldb.OpenChannel) { c.RemoteNextRevocation = new(btcec.PublicKey) },
		"sent":               func(c *channeldb.OpenChannel) { c.TotalMSatSent = 1 },
		"received":           func(c *channeldb.OpenChannel) { c.TotalMSatReceived = 1 },
		"updated local":      func(c *channeldb.OpenChannel) { c.LocalCommitment.CommitHeight = 1 },
		"updated remote":     func(c *channeldb.OpenChannel) { c.RemoteCommitment.CommitHeight = 1 },
		"log":                func(c *channeldb.OpenChannel) { c.RemoteCommitment.LocalLogIndex = 1 },
		"htlc index":         func(c *channeldb.OpenChannel) { c.LocalCommitment.RemoteHtlcIndex = 1 },
		"htlc":               func(c *channeldb.OpenChannel) { c.LocalCommitment.Htlcs = []channeldb.HTLC{{}} },
		"missing commitment": func(c *channeldb.OpenChannel) { c.RemoteCommitment.CommitTx = nil },
	} {
		c := pending()
		mutate(c)
		if unused(c) {
			t.Errorf("accepted %s", name)
		}
	}
}
