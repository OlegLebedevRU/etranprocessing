# Schema 039. Independent console reservation

The two partial unique indexes use (terminal_id, session_type). The channel
constraint already requires exclusive for console. A console therefore
reserves one console slot, independently of video. Legacy video reserves
both video channels. The two negotiated media channels still coexist.

No active row, timestamp, rate or usage record changes. Each session has
its own provider identity, meter and end. IoT enforces common owner,
terminal, tenant and portal session. Drain before downgrade.
