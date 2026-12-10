mod peer;
mod gaming_wasm {
    use super::peer::PeerProtocol;
    use chia_gaming::peer_session::coordination::TerminalCommand;
    use chia_gaming::peer_session::session::ChannelOutput;

    use std::cell::RefCell;
    use std::collections::{BTreeMap, BTreeSet};
    use std::convert::TryFrom;
    #[cfg(target_family = "wasm")]
    use std::sync::atomic::{AtomicBool, Ordering};

    use hex::FromHexError;

    use rand::{RngExt, SeedableRng};
    use rand_chacha::ChaCha8Rng;
    use serde::{Deserialize, Serialize};

    use chia_gaming::clvm_execution::{
        diagnose_clvm as diagnose_clvm_token, DebugMetadataCollection, DiagnosticToken,
    };
    use chia_gaming::common::protocol_timeout_bounds::{
        MAX_SESSION_TIMEOUT_BLOCKS, MIN_SESSION_TIMEOUT_BLOCKS,
    };
    use chia_gaming::common::types::ChaCha8SerializationWrapper;

    use wasm_bindgen::prelude::*;

    use chia_gaming::common::load_clvm::wasm_cache_file;
    use chia_gaming::common::standard_coin::{
        private_to_public_key, puzzle_hash_for_pk, sign_agg_sig_me, ChiaIdentity,
    };

    use chia_gaming::channel_state::types::ReadableMove;
    use chia_gaming::common::types;
    use chia_gaming::common::types::{
        convert_coinset_org_spend_to_spend, normalize_fee_offer_bundle, Aggsig, AllocEncoder,
        Amount, CoinID, CoinSpend, CoinString, CoinsetCoin, CoinsetSpendBundle, CoinsetSpendRecord,
        GameID, GameType, Hash, LocalProposalId, Node, PrivateKey, Program, ProgramRef, PublicKey,
        Puzzle, PuzzleHash, Sha256Input, Sha256tree, Spend, SpendBundle, Timeout, ToQuotedProgram,
    };
    use chia_gaming::game_session::{GameSession, GameSessionConfig, TerminalHandoffCommand};
    use chia_gaming::session_phases::effects::{
        AttachmentFailurePolicy, CoinOfInterest, FailedGameAction, FeeConfiguration,
        GameNotification, GameSessionEvent, SubmissionFeeIntent,
    };
    use chia_gaming::session_phases::game_collection;
    use chia_gaming::session_phases::handshake::{CoinSpendRequest, RawCoinCondition};
    use chia_gaming::session_phases::proposal::{GameProposal, ProposalParameters};
    use chia_gaming::transaction_manager::{
        external_input_coins, CoinStateRecord, FeeSourceDisposition, ManagerDrain,
        SubmissionAttemptRelationship, SubmissionAttemptStatus, SubmissionDrainFailureStage,
        SubmissionFeeSource, TransactionManager,
    };
    use chia_gaming::wallet_spend::{
        build_unsigned_wallet_spends, WalletCoinCandidate, WalletSpendPurpose,
    };
    use chia_protocol::SpendBundle as ProtocolSpendBundle;
    use chia_traits::Streamable;
    use clvm_traits::{ClvmEncoder, ToClvm};
    use flate2::Decompress;
    use flate2::FlushDecompress;

    #[cfg(target_arch = "wasm32")]
    use lol_alloc::{FreeListAllocator, LockedAllocator};

    #[cfg(target_arch = "wasm32")]
    #[global_allocator]
    static ALLOCATOR: LockedAllocator<FreeListAllocator> =
        LockedAllocator::new(FreeListAllocator::new());

    #[wasm_bindgen(typescript_custom_section)]
    const TS_APPEND_CONTENT: &'static str = include_str!("../contract.d.ts");

    #[derive(Serialize, Deserialize)]
    pub(super) struct Channel {
        #[serde(skip)]
        allocator: AllocEncoder,
        #[serde(skip)]
        rng: ChaCha8SerializationWrapper,
        cradle: TransactionManager<GameSession>,
    }

    /// Increment for every incompatible change to the persisted `Channel`
    /// shape, including incompatible shapes owned by nested Rust types.
    const GAME_SESSION_SERIALIZATION_SCHEMA: u32 = 24;

    #[cfg(test)]
    mod serialization_schema_tests {
        use super::*;

        #[test]
        fn exported_game_session_serialization_schema_is_current() {
            assert_eq!(game_session_serialization_schema(), 24);
        }
    }

    #[derive(Serialize)]
    struct JsWatchCoinEntry {
        coin_name: String,
        coin_string: String,
    }

    #[derive(Serialize)]
    struct JsTransactionSubmission {
        id: String,
        attempt_token: String,
        predecessor_attempt_token: Option<String>,
        relationship: &'static str,
        bundle: JsSpendBundle,
        fee_request: Option<JsFeeRequest>,
    }

    #[derive(Serialize)]
    struct JsSubmissionDrain {
        submissions: Vec<JsTransactionSubmission>,
        retired_submission_ids: Vec<String>,
        fee_retirements: Vec<JsFeeRetirement>,
        failures: Vec<JsSubmissionDrainFailure>,
    }

    #[derive(Serialize)]
    struct JsFeeRetirement {
        id: String,
        fee_spent: bool,
    }

    #[derive(Serialize)]
    struct JsSubmissionDrainFailure {
        candidate_index: String,
        retained_submission_id: Option<String>,
        candidate_submission_id: Option<String>,
        intent_fingerprint: Option<String>,
        stage: &'static str,
        message: String,
        rust_context: String,
    }

    #[derive(Serialize)]
    struct JsFeeRequest {
        target: String,
        amount: String,
    }

    #[derive(Serialize)]
    struct JsFinalizedSubmission {
        protocol_bundle: JsSpendBundle,
        bundle: CoinsetSpendBundle,
        applied_fee: String,
        warning: Option<String>,
        fee_source_disposition: &'static str,
        variant_fingerprint: String,
        should_broadcast: bool,
    }

    #[derive(Serialize)]
    struct JsStaleSubmissionAttempt {
        status: &'static str,
    }

    #[derive(Default)]
    struct DebugMetadataCache {
        names: BTreeSet<String>,
        metadata: DebugMetadataCollection,
    }

    thread_local! {
        static DEBUG_METADATA: RefCell<DebugMetadataCache> = RefCell::new(DebugMetadataCache::default());
    }

    #[cfg(target_family = "wasm")]
    unsafe extern "C" {
        fn __wasm_call_ctors();
    }

    #[cfg(target_family = "wasm")]
    static WASM_CTORS_RAN: AtomicBool = AtomicBool::new(false);

    /// Hosts may call this more than once; constructors must run at most once.
    #[wasm_bindgen]
    pub fn init() {
        #[cfg(target_family = "wasm")]
        {
            if WASM_CTORS_RAN.swap(true, Ordering::SeqCst) {
                return;
            }
            unsafe {
                __wasm_call_ctors();
            }
        }
    }

    #[wasm_bindgen]
    pub fn cache_file(name: &str, data: &[u8]) {
        wasm_cache_file(name, data);
    }

    #[wasm_bindgen]
    pub fn cache_debug_metadata(name: &str, data: &[u8]) -> Result<(), JsValue> {
        if !name.ends_with(".debug.clvm.bin") {
            return Err(js_error(
                "debug metadata name must end with .debug.clvm.bin",
            ));
        }
        DEBUG_METADATA.with(|cache| {
            let mut cache = cache.borrow_mut();
            if cache.names.contains(name) {
                return Err(js_error(&format!("duplicate debug metadata name {name}")));
            }
            cache
                .metadata
                .insert(data)
                .map_err(|error| js_error(&error))?;
            cache.names.insert(name.to_string());
            Ok(())
        })
    }

    #[wasm_bindgen]
    pub fn diagnose_clvm(token: &str) -> Result<String, JsValue> {
        let token = DiagnosticToken::parse(token).map_err(|error| js_error(&error))?;
        Ok(DEBUG_METADATA.with(|cache| diagnose_clvm_token(token, &cache.borrow().metadata)))
    }

    pub(super) struct ChannelConfig {
        pub(super) is_initiator: bool,
        pub(super) my_contribution: Amount,
        pub(super) their_contribution: Amount,
        pub(super) channel_timeout: i32,
        pub(super) unroll_timeout: i32,
        pub(super) reward_puzzle_hash: String,
        pub(super) genesis_challenge: String,
    }

    struct GameConfigPartial {
        game_types: BTreeMap<GameType, ProgramRef>,
        is_initiator: bool,
        channel_timeout: Timeout,
        unroll_timeout: Timeout,
        my_contribution: Amount,
        their_contribution: Amount,
        reward_puzzle_hash: PuzzleHash,
        agg_sig_me_additional_data: Hash,
    }

    fn parse_session_timeout(value: i32, name: &str) -> Result<Timeout, types::Error> {
        let blocks = u64::try_from(value).map_err(|_| {
            types::Error::StrErr(format!("{name} {value} outside session timeout bounds"))
        })?;
        if !(MIN_SESSION_TIMEOUT_BLOCKS..=MAX_SESSION_TIMEOUT_BLOCKS).contains(&blocks) {
            return Err(types::Error::StrErr(format!(
                "{name} {value} outside session timeout bounds [{MIN_SESSION_TIMEOUT_BLOCKS}, {MAX_SESSION_TIMEOUT_BLOCKS}]"
            )));
        }
        Ok(Timeout::new(blocks))
    }

    #[cfg(test)]
    mod session_timeout_tests {
        use super::*;

        #[test]
        fn rejects_negative_and_out_of_range_session_timeouts() {
            for name in ["channel_timeout", "unroll_timeout"] {
                for value in [-1, 0, 2, 31] {
                    assert!(
                        parse_session_timeout(value, name).is_err(),
                        "{name}={value}"
                    );
                }
                for value in [3, 30] {
                    assert_eq!(
                        parse_session_timeout(value, name).unwrap().to_u64(),
                        value as u64
                    );
                }
            }
        }
    }

    fn parse_game_config(jsconfig: ChannelConfig) -> Result<GameConfigPartial, types::Error> {
        // Handshake does not need factories. Page load warms them in the
        // background; OffChainPhase installs the cached collection when the
        // channel becomes live.
        let game_types = BTreeMap::new();
        let reward_puzzle_hash_bytes = hex::decode(&jsconfig.reward_puzzle_hash).map_err(|e| {
            types::Error::StrErr(format!(
                "reward_puzzle_hash hex decode: {e:?} (length={})",
                jsconfig.reward_puzzle_hash.len(),
            ))
        })?;
        let genesis_challenge_bytes = hex::decode(&jsconfig.genesis_challenge).map_err(|e| {
            types::Error::StrErr(format!(
                "genesis_challenge hex decode: {e:?} (length={})",
                jsconfig.genesis_challenge.len(),
            ))
        })?;

        Ok(GameConfigPartial {
            game_types,
            is_initiator: jsconfig.is_initiator,
            channel_timeout: parse_session_timeout(jsconfig.channel_timeout, "channel_timeout")?,
            unroll_timeout: parse_session_timeout(jsconfig.unroll_timeout, "unroll_timeout")?,
            my_contribution: jsconfig.my_contribution,
            their_contribution: jsconfig.their_contribution,
            reward_puzzle_hash: PuzzleHash::from_hash(Hash::from_slice(&reward_puzzle_hash_bytes)?),
            agg_sig_me_additional_data: Hash::from_slice(&genesis_challenge_bytes)?,
        })
    }

    trait ErrIntoJs {
        type EResult;
        fn into_js(self) -> Self::EResult;
    }

    fn js_error(msg: &str) -> JsValue {
        js_sys::Error::new(msg).into()
    }

    impl ErrIntoJs for types::Error {
        type EResult = JsValue;
        fn into_js(self) -> Self::EResult {
            let token = self.diagnostic_token().map(|token| token.to_string());
            let error = js_sys::Error::new(&format!("{self:?}"));
            if let Some(token) = token {
                js_sys::Reflect::set(
                    error.as_ref(),
                    &JsValue::from_str("clvmDiagnosticToken"),
                    &JsValue::from_str(&token),
                )
                .expect("setting diagnostic token on Error must succeed");
            }
            error.into()
        }
    }

    impl ErrIntoJs for FromHexError {
        type EResult = JsValue;
        fn into_js(self) -> Self::EResult {
            js_error(&format!("{self:?}"))
        }
    }

    impl ErrIntoJs for serde_wasm_bindgen::Error {
        type EResult = JsValue;
        fn into_js(self) -> Self::EResult {
            js_error(&format!("{self:?}"))
        }
    }

    impl<X, E: ErrIntoJs<EResult = JsValue>> ErrIntoJs for Result<X, E> {
        type EResult = Result<X, JsValue>;
        fn into_js(self) -> Self::EResult {
            self.map_err(|e| e.into_js())
        }
    }

    #[derive(Serialize)]
    pub(super) struct ChannelCreated {
        pub puzzle_hash: String,
        #[serde(rename = "rewardPuzzleHash", skip_serializing_if = "Option::is_none")]
        pub reward_puzzle_hash: Option<String>,
    }

    pub(super) fn create_channel(
        config: ChannelConfig,
        seed: [u8; 32],
    ) -> Result<(Channel, String), types::Error> {
        let partial = parse_game_config(config)?;
        let mut rng = ChaCha8Rng::from_seed(seed);
        let mut allocator = AllocEncoder::new();
        let private_key: PrivateKey = rng.random();
        let identity = ChiaIdentity::new(&mut allocator, private_key)?;
        let puzzle_hash_hex = hex::encode(identity.puzzle_hash.bytes());

        let config = GameSessionConfig {
            game_types: partial.game_types,
            is_initiator: partial.is_initiator,
            identity,
            channel_timeout: partial.channel_timeout,
            unroll_timeout: partial.unroll_timeout,
            my_contribution: partial.my_contribution,
            their_contribution: partial.their_contribution,
            reward_puzzle_hash: partial.reward_puzzle_hash,
            agg_sig_me_additional_data: partial.agg_sig_me_additional_data,
        };

        let game_cradle = GameSession::new(&mut rng, config);
        let cradle = Channel {
            allocator,
            rng: ChaCha8SerializationWrapper(rng),
            cradle: TransactionManager::new(game_cradle),
        };
        Ok((cradle, puzzle_hash_hex))
    }

    pub(super) fn restore_channel(data: &[u8], seed: [u8; 32]) -> Result<Channel, types::Error> {
        let mut channel: Channel =
            bencodex::from_slice(data).map_err(|e| types::Error::StrErr(e.to_string()))?;
        channel.rng = ChaCha8SerializationWrapper(ChaCha8Rng::from_seed(seed));
        channel.cradle.restore_runtime();
        Ok(channel)
    }

    #[wasm_bindgen]
    pub fn game_session_serialization_schema() -> u32 {
        GAME_SESSION_SERIALIZATION_SCHEMA
    }

    /// Release this call's temporary CLVM on both success and error. Session
    /// state and returned values must own program bytes, never allocator-local
    /// NodePtrs: channel restoration already rebuilds sessions with a fresh allocator.
    fn call_releasing_allocator<F, T>(cradle: &mut Channel, f: F) -> Result<T, types::Error>
    where
        F: FnOnce(&mut Channel) -> Result<T, types::Error>,
    {
        let checkpoint = cradle.allocator.allocator_ref().checkpoint();
        let result = f(cradle);
        cradle.allocator.allocator().restore_checkpoint(&checkpoint);
        result
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ClvmRuntimeOutput {
        prints: Vec<String>,
        diagnostic_tokens: Vec<String>,
    }

    // A thrown call has no ChannelOutput. Transfer its buffered diagnostics to
    // the error instead, so the host can deliver them before observing failure.
    fn call_with_error_output<F, T>(
        channel: &mut Channel,
        f: F,
    ) -> Result<T, (types::Error, ClvmRuntimeOutput)>
    where
        F: FnOnce(&mut Channel) -> Result<T, types::Error>,
    {
        call_releasing_allocator(channel, f).map_err(|error| {
            let output = ClvmRuntimeOutput {
                prints: channel.allocator.drain_runtime_prints(),
                diagnostic_tokens: channel
                    .allocator
                    .drain_clvm_diagnostics()
                    .map(|token| token.to_string())
                    .collect(),
            };
            (error, output)
        })
    }

    impl PeerProtocol {
        fn with_game<T>(
            &self,
            f: impl FnOnce(&mut Channel) -> Result<T, types::Error>,
        ) -> Result<T, JsValue> {
            let mut channel = self.inner.channel.borrow_mut();
            let channel = channel
                .as_mut()
                .ok_or_else(|| js_error("session has no channel"))?;
            call_with_error_output(channel, f).map_err(|(error, output)| {
                let error = error.into_js();
                js_sys::Reflect::set(
                    &error,
                    &"clvmRuntimeOutput".into(),
                    &serde_wasm_bindgen::to_value(&output)
                        .expect("runtime output contains only strings"),
                )
                .expect("setting runtime output on Error must succeed");
                error
            })
        }

        fn with_game_output(
            &self,
            f: impl FnOnce(&mut Channel) -> Result<ChannelOutput, types::Error>,
        ) -> Result<JsValue, JsValue> {
            let mut output = self.with_game(f)?;
            self.inner
                .collect_output(&mut output)
                .map_err(|reason| js_error(&reason))?;
            channel_output_to_js(&output).into_js()
        }
    }

    impl Channel {
        pub(super) fn pending_terminal(&self) -> Option<TerminalCommand> {
            self.cradle
                .pending_terminal_handoff()
                .map(|command| TerminalCommand {
                    id: command.id.to_string(),
                    message: command.message,
                })
        }

        fn collect(&mut self, action_succeeded: bool) -> Result<ChannelOutput, types::Error> {
            Ok(ChannelOutput {
                drain: self.cradle.flush_and_collect(&mut self.allocator)?,
                command: self.cradle.pending_terminal_handoff(),
                terminal: self.cradle.is_fully_resolved(),
                handshake_failed: self.cradle.is_failed() && !self.cradle.handshake_finished(),
                on_chain: self.cradle.is_on_chain(),
                action_succeeded,
            })
        }

        fn action(
            &mut self,
            context: Option<(GameID, FailedGameAction)>,
            f: impl FnOnce(&mut Self) -> Result<(), types::Error>,
        ) -> Result<ChannelOutput, types::Error> {
            let succeeded = match f(self) {
                Ok(()) => true,
                Err(error) => {
                    self.cradle.push_event(
                        &mut self.allocator,
                        GameSessionEvent::Notification(GameNotification::ActionFailed {
                            id: context.as_ref().map(|(id, _)| *id),
                            action: context.map(|(_, action)| action),
                            reason: format!("{error:?}"),
                        }),
                    );
                    false
                }
            };
            self.collect(succeeded)
        }
    }

    impl chia_gaming::peer_session::session::Channel for Channel {
        fn status(&self) -> (bool, bool) {
            (
                self.cradle.handshake_finished(),
                self.cradle.is_fully_resolved() || self.cradle.is_on_chain(),
            )
        }
        fn handshake_offer_sent(&self) -> bool {
            self.cradle.handshake_offer_sent()
        }
        fn peer_setup_ended(&mut self, handshake_failed: bool) -> Result<ChannelOutput, String> {
            call_releasing_allocator(self, |channel| {
                channel
                    .cradle
                    .peer_setup_ended(&mut channel.allocator, handshake_failed)?;
                channel.collect(true)
            })
            .map_err(|error| format!("{error:?}"))
        }
        fn deliver(&mut self, body: &[u8]) -> Result<ChannelOutput, String> {
            call_releasing_allocator(self, |channel| {
                channel.action(None, |channel| channel.cradle.deliver_message(body))
            })
            .map_err(|error| format!("{error:?}"))
        }
        fn complete_terminal(&mut self) -> Result<ChannelOutput, String> {
            call_releasing_allocator(self, |channel| {
                channel.cradle.complete_outbound_terminal_handoff()?;
                channel.collect(true)
            })
            .map_err(|error| format!("{error:?}"))
        }
    }

    #[cfg(test)]
    mod session_allocator_tests {
        use super::*;

        fn session() -> Channel {
            for name in [
                "clsp/referee/onchain/referee.clvm.bin",
                "clsp/unroll/unroll_puzzle_state_channel_unrolling.clvm.bin",
            ] {
                let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("..")
                    .join(name);
                wasm_cache_file(name, &std::fs::read(path).unwrap());
            }
            let mut allocator = AllocEncoder::new();
            let mut rng = ChaCha8Rng::from_seed([42; 32]);
            let identity = ChiaIdentity::new(&mut allocator, rng.random()).unwrap();
            let config = GameSessionConfig {
                game_types: BTreeMap::new(),
                is_initiator: true,
                reward_puzzle_hash: identity.puzzle_hash.clone(),
                identity,
                my_contribution: Amount::new(100),
                their_contribution: Amount::new(100),
                channel_timeout: Timeout::new(5),
                unroll_timeout: Timeout::new(15),
                agg_sig_me_additional_data: Hash::from_bytes([0; 32]),
            };
            let cradle = TransactionManager::new(GameSession::new(&mut rng, config));
            Channel {
                allocator,
                rng: ChaCha8SerializationWrapper(rng),
                cradle,
            }
        }

        fn allocation_counts(cradle: &Channel) -> (usize, usize, usize) {
            let allocator = cradle.allocator.allocator_ref();
            (
                allocator.pair_count(),
                allocator.atom_count(),
                allocator.heap_size(),
            )
        }

        fn allocate_program(cradle: &mut Channel) -> Result<Program, types::Error> {
            let node = vec!["temporary CLVM allocation"; 10_000]
                .to_clvm(&mut cradle.allocator)
                .unwrap();
            Program::from_nodeptr(&cradle.allocator, node)
        }

        fn fail_after_printing(channel: &mut Channel) -> Result<(), types::Error> {
            // (c ("not_an_operator")
            //    ("debug_print" (q . "game.rue:4:5") (q . "before error")))
            let program = Program::from_hex(concat!(
                "ff04ffff8f6e6f745f616e5f6f70657261746f7280ffff8b64656275675f7072696e74",
                "ffff018c67616d652e7275653a343a35ffff018c6265666f7265206572726f728080",
            ))?
            .to_nodeptr(&mut channel.allocator)?;
            chia_gaming::clvm_execution::run_clvm_with_runtime_prints(
                &mut channel.allocator,
                program,
                clvmr::allocator::NodePtr::NIL,
                1_000_000,
            )?;
            Ok(())
        }

        #[test]
        fn failed_channel_action_emits_print_and_diagnostic_before_error() {
            let mut channel = session();
            let output = channel.action(None, fail_after_printing).unwrap();
            assert!(!output.action_succeeded);
            let events: Vec<_> = output.drain.events.into_iter().collect();
            assert!(matches!(&events[0], GameSessionEvent::Log(line)
                if line == "[clvm-print] game.rue:4:5: \"before error\""));
            assert!(matches!(&events[1], GameSessionEvent::ClvmDiagnostic(_)));
            assert!(matches!(
                &events[2],
                GameSessionEvent::Notification(GameNotification::ActionFailed { .. })
            ));
            let followup = channel.collect(true).unwrap();
            assert!(!followup.drain.events.iter().any(|event| matches!(
                event,
                GameSessionEvent::Log(_) | GameSessionEvent::ClvmDiagnostic(_)
            )));
        }

        #[test]
        fn thrown_channel_call_transfers_output_without_leaving_stale_events() {
            let mut channel = session();
            let baseline = allocation_counts(&channel);
            let (error, output) = call_with_error_output(&mut channel, fail_after_printing)
                .expect_err("call should throw");
            let token = error
                .diagnostic_token()
                .expect("original error token")
                .to_string();
            assert_eq!(
                output.prints,
                ["[clvm-print] game.rue:4:5: \"before error\""]
            );
            assert_eq!(output.diagnostic_tokens, [token]);
            assert_eq!(allocation_counts(&channel), baseline);
            for _ in 0..2 {
                let followup = channel.collect(true).unwrap();
                assert!(!followup.drain.events.iter().any(|event| matches!(
                    event,
                    GameSessionEvent::Log(_) | GameSessionEvent::ClvmDiagnostic(_)
                )));
            }
        }

        #[test]
        fn repeated_session_calls_release_temporary_clvm() {
            let mut cradle = session();
            let baseline = allocation_counts(&cradle);
            for _ in 0..100 {
                let program = call_releasing_allocator(&mut cradle, allocate_program).unwrap();
                call_releasing_allocator(&mut cradle, |cradle| {
                    assert_eq!(allocation_counts(cradle), baseline);
                    // Owned output remains usable after its producing call is released.
                    let node = program.to_nodeptr(&mut cradle.allocator)?;
                    assert_eq!(Program::from_nodeptr(&cradle.allocator, node)?, program);
                    Ok(())
                })
                .unwrap();
            }
        }

        #[test]
        fn session_calls_preserve_preexisting_clvm() {
            let mut cradle = session();
            let node = ("retained before call", 42)
                .to_clvm(&mut cradle.allocator)
                .unwrap();
            let before = Program::from_nodeptr(&cradle.allocator, node).unwrap();
            let baseline = allocation_counts(&cradle);
            call_releasing_allocator(&mut cradle, allocate_program).unwrap();
            call_releasing_allocator(&mut cradle, |cradle| {
                assert_eq!(allocation_counts(cradle), baseline);
                assert_eq!(Program::from_nodeptr(&cradle.allocator, node)?, before);
                Ok(())
            })
            .unwrap();
        }

        #[test]
        fn failed_session_call_releases_clvm_and_preserves_error() {
            let mut cradle = session();
            let baseline = allocation_counts(&cradle);
            // Test before JsValue conversion, which requires a WASM host.
            let result: Result<(), types::Error> =
                call_releasing_allocator(&mut cradle, |cradle| {
                    allocate_program(cradle)?;
                    Err(types::Error::StrErr(
                        "call failed after allocating".to_string(),
                    ))
                });
            assert!(matches!(result, Err(types::Error::StrErr(message))
                if message == "call failed after allocating"));
            assert_eq!(allocation_counts(&cradle), baseline);
        }
    }

    fn watch_coin_entries(cradle: &Channel) -> Vec<JsWatchCoinEntry> {
        watch_coin_entries_from_coins(&cradle.cradle.snapshot_watched_coins())
    }

    fn watch_coin_entries_from_coins(coins: &[CoinString]) -> Vec<JsWatchCoinEntry> {
        coins
            .iter()
            .map(|cs| JsWatchCoinEntry {
                coin_name: hex::encode(cs.to_coin_id().bytes()),
                coin_string: coin_string_to_hex(cs),
            })
            .collect()
    }

    fn attach_funding_inputs(result: &JsValue, inputs: &[CoinString]) -> Result<(), JsValue> {
        let succeeded = js_sys::Reflect::get(result, &"actionSucceeded".into())?
            .as_bool()
            .unwrap_or(false);
        if succeeded {
            let entries = serde_wasm_bindgen::to_value(&watch_coin_entries_from_coins(inputs))
                .map_err(|e| JsValue::from_str(&e.to_string()))?;
            js_sys::Reflect::set(result, &"fundingInputs".into(), &entries)?;
        }
        Ok(())
    }

    fn attempt_status_to_js(status: SubmissionAttemptStatus) -> String {
        match status {
            SubmissionAttemptStatus::Applied => "applied",
            SubmissionAttemptStatus::Stale => "stale",
        }
        .to_string()
    }

    #[derive(Deserialize)]
    struct JsCoinStateRecord {
        /// Full coin string, hex-encoded.
        coin: String,
        created_height: Option<u64>,
        spent_height: Option<u64>,
    }

    fn hex_to_coinstring(hex: &str) -> Result<CoinString, types::Error> {
        let coinstring_bytes = hex::decode(hex).map_err(|e| {
            types::Error::StrErr(format!(
                "hex_to_coinstring failed: {e:?}, input length={}, input={:?}",
                hex.len(),
                if hex.len() > 64 { &hex[..64] } else { hex },
            ))
        })?;
        Ok(CoinString::from_bytes(&coinstring_bytes))
    }

    fn coinset_spend_bundle_to_spend_bundle(
        bundle: &CoinsetSpendBundle,
    ) -> Result<SpendBundle, types::Error> {
        let mut spends = Vec::with_capacity(bundle.coin_spends.len());
        for s in bundle.coin_spends.iter() {
            let mut converted = convert_coinset_org_spend_to_spend(
                &s.coin.parent_coin_info,
                &s.coin.puzzle_hash,
                s.coin.amount,
                &s.puzzle_reveal,
                &s.solution,
            )?;
            converted.bundle.signature = Aggsig::default();
            spends.push(converted);
        }

        if let Some(first) = spends.first_mut() {
            let agg_sig = check_for_hex(&bundle.aggregated_signature).into_e()?;
            first.bundle.signature = Aggsig::from_slice(&agg_sig)?;
        }

        Ok(SpendBundle { name: None, spends })
    }

    // Deprecated puzzles not in chia-puzzles crate (kept for zlib dictionary compat)
    const LEGACY_CAT_MOD_HEX: &str = "ff02ffff01ff02ff5effff04ff02ffff04ffff04ff05ffff04ffff0bff2cff0580ffff04ff0bff80808080ffff04ffff02ff17ff2f80ffff04ff5fffff04ffff02ff2effff04ff02ffff04ff17ff80808080ffff04ffff0bff82027fff82057fff820b7f80ffff04ff81bfffff04ff82017fffff04ff8202ffffff04ff8205ffffff04ff820bffff80808080808080808080808080ffff04ffff01ffffffff81ca3dff46ff0233ffff3c04ff01ff0181cbffffff02ff02ffff03ff05ffff01ff02ff32ffff04ff02ffff04ff0dffff04ffff0bff22ffff0bff2cff3480ffff0bff22ffff0bff22ffff0bff2cff5c80ff0980ffff0bff22ff0bffff0bff2cff8080808080ff8080808080ffff010b80ff0180ffff02ffff03ff0bffff01ff02ffff03ffff09ffff02ff2effff04ff02ffff04ff13ff80808080ff820b9f80ffff01ff02ff26ffff04ff02ffff04ffff02ff13ffff04ff5fffff04ff17ffff04ff2fffff04ff81bfffff04ff82017fffff04ff1bff8080808080808080ffff04ff82017fff8080808080ffff01ff088080ff0180ffff01ff02ffff03ff17ffff01ff02ffff03ffff20ff81bf80ffff0182017fffff01ff088080ff0180ffff01ff088080ff018080ff0180ffff04ffff04ff05ff2780ffff04ffff10ff0bff5780ff778080ff02ffff03ff05ffff01ff02ffff03ffff09ffff02ffff03ffff09ff11ff7880ffff0159ff8080ff0180ffff01818f80ffff01ff02ff7affff04ff02ffff04ff0dffff04ff0bffff04ffff04ff81b9ff82017980ff808080808080ffff01ff02ff5affff04ff02ffff04ffff02ffff03ffff09ff11ff7880ffff01ff04ff78ffff04ffff02ff36ffff04ff02ffff04ff13ffff04ff29ffff04ffff0bff2cff5b80ffff04ff2bff80808080808080ff398080ffff01ff02ffff03ffff09ff11ff2480ffff01ff04ff24ffff04ffff0bff20ff2980ff398080ffff010980ff018080ff0180ffff04ffff02ffff03ffff09ff11ff7880ffff0159ff8080ff0180ffff04ffff02ff7affff04ff02ffff04ff0dffff04ff0bffff04ff17ff808080808080ff80808080808080ff0180ffff01ff04ff80ffff04ff80ff17808080ff0180ffffff02ffff03ff05ffff01ff04ff09ffff02ff26ffff04ff02ffff04ff0dffff04ff0bff808080808080ffff010b80ff0180ff0bff22ffff0bff2cff5880ffff0bff22ffff0bff22ffff0bff2cff5c80ff0580ffff0bff22ffff02ff32ffff04ff02ffff04ff07ffff04ffff0bff2cff2c80ff8080808080ffff0bff2cff8080808080ffff02ffff03ffff07ff0580ffff01ff0bffff0102ffff02ff2effff04ff02ffff04ff09ff80808080ffff02ff2effff04ff02ffff04ff0dff8080808080ffff01ff0bff2cff058080ff0180ffff04ffff04ff28ffff04ff5fff808080ffff02ff7effff04ff02ffff04ffff04ffff04ff2fff0580ffff04ff5fff82017f8080ffff04ffff02ff7affff04ff02ffff04ff0bffff04ff05ffff01ff808080808080ffff04ff17ffff04ff81bfffff04ff82017fffff04ffff0bff8204ffffff02ff36ffff04ff02ffff04ff09ffff04ff820affffff04ffff0bff2cff2d80ffff04ff15ff80808080808080ff8216ff80ffff04ff8205ffffff04ff820bffff808080808080808080808080ff02ff2affff04ff02ffff04ff5fffff04ff3bffff04ffff02ffff03ff17ffff01ff09ff2dffff0bff27ffff02ff36ffff04ff02ffff04ff29ffff04ff57ffff04ffff0bff2cff81b980ffff04ff59ff80808080808080ff81b78080ff8080ff0180ffff04ff17ffff04ff05ffff04ff8202ffffff04ffff04ffff04ff24ffff04ffff0bff7cff2fff82017f80ff808080ffff04ffff04ff30ffff04ffff0bff81bfffff0bff7cff15ffff10ff82017fffff11ff8202dfff2b80ff8202ff808080ff808080ff138080ff80808080808080808080ff018080";

    const OFFER_MOD_OLD_HEX: &str = "ff02ffff01ff02ff0affff04ff02ffff04ff03ff80808080ffff04ffff01ffff333effff02ffff03ff05ffff01ff04ffff04ff0cffff04ffff02ff1effff04ff02ffff04ff09ff80808080ff808080ffff02ff16ffff04ff02ffff04ff19ffff04ffff02ff0affff04ff02ffff04ff0dff80808080ff808080808080ff8080ff0180ffff02ffff03ff05ffff01ff04ffff04ff08ff0980ffff02ff16ffff04ff02ffff04ff0dffff04ff0bff808080808080ffff010b80ff0180ff02ffff03ffff07ff0580ffff01ff0bffff0102ffff02ff1effff04ff02ffff04ff09ff80808080ffff02ff1effff04ff02ffff04ff0dff8080808080ffff01ff0bffff0101ff058080ff0180ff018080";

    const LATEST_OFFER_VERSION: u16 = 6;

    fn zdict_for_version(version: u16) -> Result<Vec<u8>, String> {
        let legacy_cat =
            hex::decode(LEGACY_CAT_MOD_HEX).map_err(|e| format!("bad LEGACY_CAT_MOD hex: {e}"))?;
        let offer_old =
            hex::decode(OFFER_MOD_OLD_HEX).map_err(|e| format!("bad OFFER_MOD_OLD hex: {e}"))?;

        // ZDICT entries indexed by version-1.
        // Mirrors chia-blockchain/chia/wallet/util/puzzle_compression.py
        let dicts: [&[u8]; 6] = [
            // v1: standard puzzle + legacy CAT
            &[
                chia_puzzles::P2_DELEGATED_PUZZLE_OR_HIDDEN_PUZZLE.as_slice(),
                legacy_cat.as_slice(),
            ]
            .concat(),
            // v2: old offer/settlement mod
            &offer_old,
            // v3: singleton + NFT puzzles
            &[
                chia_puzzles::SINGLETON_TOP_LAYER_V1_1.as_slice(),
                chia_puzzles::NFT_STATE_LAYER.as_slice(),
                chia_puzzles::NFT_OWNERSHIP_LAYER.as_slice(),
                chia_puzzles::NFT_METADATA_UPDATER_DEFAULT.as_slice(),
                chia_puzzles::NFT_OWNERSHIP_TRANSFER_PROGRAM_ONE_WAY_CLAIM_WITH_ROYALTIES
                    .as_slice(),
            ]
            .concat(),
            // v4: current CAT puzzle
            chia_puzzles::CAT_PUZZLE.as_slice(),
            // v5: current settlement payment
            chia_puzzles::SETTLEMENT_PAYMENT.as_slice(),
            // v6: empty (compatibility break)
            &[],
        ];

        let mut result = Vec::new();
        let end = (version as usize).min(dicts.len());
        for dict in &dicts[..end] {
            result.extend_from_slice(dict);
        }
        Ok(result)
    }

    fn decompress_offer_with_zdict(data: &[u8], zdict: &[u8]) -> Result<Vec<u8>, String> {
        let mut d = Decompress::new(true);
        let mut output = vec![0u8; 6 * 1024 * 1024];
        let result = d.decompress(data, &mut output, FlushDecompress::Finish);
        match result {
            Ok(_status) => {
                let total = d.total_out() as usize;
                output.truncate(total);
                Ok(output)
            }
            Err(e) => {
                if e.needs_dictionary().is_none() {
                    return Err(format!("zlib decompression error: {e}"));
                }
                d.set_dictionary(zdict)
                    .map_err(|e| format!("set_dictionary: {e}"))?;
                let consumed = d.total_in() as usize;
                let produced = d.total_out() as usize;
                d.decompress(
                    &data[consumed..],
                    &mut output[produced..],
                    FlushDecompress::Finish,
                )
                .map_err(|e| format!("decompression after set_dictionary: {e}"))?;
                let total = d.total_out() as usize;
                output.truncate(total);
                Ok(output)
            }
        }
    }

    fn decode_offer_to_spend_bundle(offer_bech32: &str) -> Result<SpendBundle, String> {
        // Chia offers are bech32m-encoded but routinely exceed the bech32 crate's
        // 1023-character CODE_LENGTH cap. bech32::decode rejects them on that cap
        // before validating the checksum (surfacing as the misleading "no valid
        // bech32 or bech32m checksum"). Decode with a bech32m checksum whose
        // length cap is lifted, matching chia's own offer decoding which raises
        // bech32_decode's max_length.
        enum OfferBech32m {}
        impl bech32::Checksum for OfferBech32m {
            type MidstateRepr = u32;
            type CorrectionField = <bech32::Bech32m as bech32::Checksum>::CorrectionField;
            const ROOT_GENERATOR: Self::CorrectionField =
                <bech32::Bech32m as bech32::Checksum>::ROOT_GENERATOR;
            const ROOT_EXPONENTS: core::ops::RangeInclusive<usize> =
                <bech32::Bech32m as bech32::Checksum>::ROOT_EXPONENTS;
            const CODE_LENGTH: usize = usize::MAX;
            const CHECKSUM_LENGTH: usize = 6;
            const GENERATOR_SH: [u32; 5] = [
                0x3b6a_57b2,
                0x2650_8e6d,
                0x1ea1_19fa,
                0x3d42_33dd,
                0x2a14_62b3,
            ];
            const TARGET_RESIDUE: u32 = 0x2bc8_30a3;
        }

        let checked =
            bech32::primitives::decode::CheckedHrpstring::new::<OfferBech32m>(offer_bech32)
                .map_err(|e| format!("bech32m decode error: {e}"))?;
        let raw_bytes: Vec<u8> = checked.byte_iter().collect();

        if raw_bytes.len() < 3 {
            return Err(format!("offer data too short ({} bytes)", raw_bytes.len()));
        }

        let version = u16::from_be_bytes([raw_bytes[0], raw_bytes[1]]);
        if version > LATEST_OFFER_VERSION {
            return Err(format!(
                "offer compression version {version} unsupported (max {LATEST_OFFER_VERSION})"
            ));
        }

        let zdict = zdict_for_version(version)?;
        let decompressed = decompress_offer_with_zdict(&raw_bytes[2..], &zdict)?;

        let proto_bundle = ProtocolSpendBundle::from_bytes(&decompressed)
            .map_err(|e| format!("streamable parse: {e}"))?;

        let agg_sig = Aggsig::from_bls(proto_bundle.aggregated_signature);
        let mut first = true;
        let spends = proto_bundle
            .coin_spends
            .into_iter()
            .map(|cs| -> Result<CoinSpend, String> {
                let coin_string = CoinString::from_parts(
                    &CoinID::new(
                        Hash::from_slice(cs.coin.parent_coin_info.as_ref())
                            .expect("parent_coin_info is 32 bytes"),
                    ),
                    &PuzzleHash::from_hash(
                        Hash::from_slice(cs.coin.puzzle_hash.as_ref())
                            .expect("puzzle_hash is 32 bytes"),
                    ),
                    &Amount::new(cs.coin.amount),
                );
                let sig = if first {
                    first = false;
                    agg_sig.clone()
                } else {
                    Aggsig::default()
                };
                Ok(CoinSpend {
                    coin: coin_string,
                    bundle: Spend {
                        puzzle: Puzzle::from_bytes(cs.puzzle_reveal.as_ref())
                            .map_err(|error| format!("invalid puzzle reveal: {error:?}"))?,
                        solution: Program::from_bytes(cs.solution.as_ref())
                            .map_err(|error| format!("invalid solution: {error:?}"))?
                            .into(),
                        signature: sig,
                    },
                })
            })
            .collect::<Result<Vec<_>, _>>()?;

        Ok(SpendBundle { name: None, spends })
    }

    #[wasm_bindgen]
    pub fn convert_offer_to_coinset_org(offer_bech32: &str) -> Result<JsValue, JsValue> {
        let bundle = decode_offer_to_spend_bundle(offer_bech32)
            .map_err(|e| JsValue::from_str(&format!("offer decode error: {e}")))?;
        serde_wasm_bindgen::to_value(&spend_bundle_to_coinset_js(&bundle)?).into_js()
    }

    #[derive(Deserialize)]
    #[serde(tag = "kind", rename_all = "lowercase")]
    enum JsWalletFeeSource {
        Offer { offer: String },
        Bundle { bundle: CoinsetSpendBundle },
        Failure { reason: String },
    }

    fn coin_string_to_hex(cs: &CoinString) -> String {
        let cs_bytes = cs.to_bytes();
        hex::encode(cs_bytes)
    }

    fn spend_bundle_to_coinset_js(spend: &SpendBundle) -> Result<CoinsetSpendBundle, JsValue> {
        let mut aggsig = Aggsig::default();
        for cs in spend.spends.iter() {
            aggsig += cs.bundle.signature.clone();
        }
        let mut coin_spends = Vec::new();
        for s in spend.spends.iter() {
            if let Some((parent, pph, amt)) = s.coin.to_parts() {
                coin_spends.push(CoinsetSpendRecord {
                    coin: CoinsetCoin {
                        amount: amt.to_u64(),
                        parent_coin_info: format!("0x{}", hex::encode(parent.bytes())),
                        puzzle_hash: format!("0x{}", hex::encode(pph.bytes())),
                    },
                    puzzle_reveal: format!("0x{}", s.bundle.puzzle.to_program().to_hex()),
                    solution: format!("0x{}", s.bundle.solution.p().to_hex()),
                });
            } else {
                return Err(JsValue::from_str(&format!("bad coin string {s:?}")));
            }
        }

        Ok(CoinsetSpendBundle {
            aggregated_signature: format!("0x{}", hex::encode(aggsig.bytes())),
            coin_spends,
        })
    }

    #[derive(Deserialize)]
    struct JsGameProposal {
        // First generated member's initial validation puzzle hash, as 32-byte hex.
        game_type: String,
        timeout: u64,
        sender_is_player_a: bool,
        parameters: ProposalParameters,
    }

    fn string_to_game_id(id: &str) -> Result<GameID, JsValue> {
        Ok(GameID(id.parse::<u64>().map_err(|e| {
            JsValue::from_str(&format!("bad game id: {e}"))
        })?))
    }

    fn string_to_local_proposal_id(id: &str) -> Result<LocalProposalId, JsValue> {
        Ok(LocalProposalId(id.parse::<u64>().map_err(|e| {
            JsValue::from_str(&format!("bad proposal id: {e}"))
        })?))
    }

    fn parse_game_type_hex(hex_id: &str) -> Result<GameType, JsValue> {
        let trimmed = hex_id.strip_prefix("0x").unwrap_or(hex_id);
        let bytes = hex::decode(trimmed).map_err(|e| {
            JsValue::from_str(&format!("game_type must be hex of a 32-byte hash: {e}"))
        })?;
        let hash = Hash::from_slice(&bytes)
            .map_err(|e| JsValue::from_str(&format!("game_type must be a 32-byte hash: {e}")))?;
        Ok(GameType::from_hash(hash))
    }

    #[derive(Serialize)]
    struct JsPackageIdentity {
        key: String,
        id: String,
    }

    /// Bootstrap metadata: catalog `key` plus first-member validation puzzle hash `id`.
    /// Package build discovers `id` by running the factory with representative parameters.
    /// Peer/WASM wire uses `id` (the hash). The JS session model and saves use catalog keys.
    #[wasm_bindgen]
    pub fn registered_game_packages() -> Result<JsValue, JsValue> {
        let mut allocator = AllocEncoder::new();
        let ids = game_collection::production_package_ids(&mut allocator);
        let list: Vec<JsPackageIdentity> = ids
            .into_iter()
            .map(|(key, id)| JsPackageIdentity {
                key,
                id: id.to_string(),
            })
            .collect();
        serde_wasm_bindgen::to_value(&list).map_err(|e| JsValue::from_str(&format!("{e}")))
    }

    #[derive(Serialize)]
    struct JsCoinOfInterest {
        label: String,
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        game_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        game_coin_kind: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_blocks_remaining: Option<u32>,
    }

    fn terminal_handoff_command_to_js(command: &TerminalHandoffCommand) -> JsValue {
        let obj = js_sys::Object::new();
        let _ = js_sys::Reflect::set(
            &obj,
            &"id".into(),
            &JsValue::from_str(&command.id.to_string()),
        );
        let bytes = js_sys::Uint8Array::from(command.message.as_slice());
        let _ = js_sys::Reflect::set(&obj, &"message".into(), &bytes);
        obj.into()
    }

    #[derive(Serialize)]
    struct JsSpend {
        puzzle: String,
        solution: String,
        signature: String,
    }

    #[derive(Serialize)]
    struct JsCoinSpend {
        coin: String,
        bundle: JsSpend,
    }

    #[derive(Serialize)]
    struct JsSpendBundle {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        spends: Vec<JsCoinSpend>,
    }

    #[derive(Serialize, Deserialize)]
    struct JsRawCoinCondition {
        opcode: u32,
        args: Vec<String>,
    }

    #[derive(Serialize)]
    struct JsCoinSpendRequest {
        /// Decimal rather than a JS number: wallet amounts are u64 and must not
        /// cross the WASM boundary through IEEE-754.
        amount: String,
        fee: String,
        conditions: Vec<JsRawCoinCondition>,
        coin_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_height: Option<u64>,
    }

    fn raw_condition_to_js(cond: &RawCoinCondition) -> JsRawCoinCondition {
        JsRawCoinCondition {
            opcode: cond.opcode,
            args: cond.args.iter().map(hex::encode).collect(),
        }
    }

    fn coin_spend_request_to_js(req: &CoinSpendRequest) -> JsCoinSpendRequest {
        JsCoinSpendRequest {
            amount: req.amount.to_u64().to_string(),
            fee: req.fee.to_u64().to_string(),
            conditions: req.conditions.iter().map(raw_condition_to_js).collect(),
            coin_id: req.coin_id.as_ref().map(|c| hex::encode(c.bytes())),
            max_height: req.max_height,
        }
    }

    fn spend_to_js(spend: &Spend) -> JsSpend {
        JsSpend {
            puzzle: spend.puzzle.to_hex(),
            solution: spend.solution.p().to_hex(),
            signature: hex::encode(spend.signature.bytes()),
        }
    }

    fn coin_spend_to_js(spend: &CoinSpend) -> JsCoinSpend {
        JsCoinSpend {
            coin: coin_string_to_hex(&spend.coin),
            bundle: spend_to_js(&spend.bundle),
        }
    }

    fn spend_bundle_to_js(spend_bundle: &SpendBundle) -> JsSpendBundle {
        JsSpendBundle {
            name: spend_bundle.name.clone(),
            spends: spend_bundle.spends.iter().map(coin_spend_to_js).collect(),
        }
    }

    trait IntoE {
        type E;
        fn into_e(self) -> Self::E;
    }

    impl IntoE for serde_wasm_bindgen::Error {
        type E = types::Error;
        fn into_e(self) -> types::Error {
            types::Error::StrErr(format!("{self:?}"))
        }
    }

    impl IntoE for wasm_bindgen::JsValue {
        type E = types::Error;
        fn into_e(self) -> types::Error {
            self.as_string()
                .map(types::Error::StrErr)
                .unwrap_or_else(|| types::Error::StrErr("unspecified error".to_string()))
        }
    }

    impl<T, Err: IntoE<E = types::Error>> IntoE for Result<T, Err> {
        type E = Result<T, types::Error>;
        fn into_e(self) -> Result<T, types::Error> {
            self.map_err(|e| e.into_e())
        }
    }

    fn json_event_to_js(val: serde_json::Value) -> Result<JsValue, types::Error> {
        val.serialize(&serde_wasm_bindgen::Serializer::json_compatible())
            .into_e()
    }

    fn notification_event_to_js(notification: &GameNotification) -> Result<JsValue, types::Error> {
        let serializer = serde_wasm_bindgen::Serializer::new()
            .serialize_missing_as_null(true)
            .serialize_large_number_types_as_bigints(true);
        let obj = js_sys::Object::new();
        let value = notification.serialize(&serializer).into_e()?;
        js_sys::Reflect::set(&obj, &"Notification".into(), &value).into_e()?;
        Ok(obj.into())
    }

    fn game_session_event_to_js(event: &GameSessionEvent) -> Result<JsValue, types::Error> {
        match event {
            GameSessionEvent::OutboundMessage(data) => {
                let obj = js_sys::Object::new();
                let arr = js_sys::Uint8Array::from(data.as_slice());
                let _ = js_sys::Reflect::set(&obj, &"OutboundMessage".into(), &arr);
                Ok(obj.into())
            }
            GameSessionEvent::OutboundTerminalMessage(_) => Err(types::Error::StrErr(
                "OutboundTerminalMessage should be intercepted before JS event serialization"
                    .to_string(),
            )),
            GameSessionEvent::OutboundTransaction(_) => Err(types::Error::StrErr(
                "OutboundTransaction should be intercepted before JS event serialization"
                    .to_string(),
            )),
            GameSessionEvent::Notification(n) => notification_event_to_js(n),
            GameSessionEvent::Log(line) => json_event_to_js(serde_json::json!({ "Log": line })),
            GameSessionEvent::ClvmDiagnostic(token) => {
                json_event_to_js(serde_json::json!({ "ClvmDiagnostic": token }))
            }
            GameSessionEvent::CoinSolutionRequest(coin) => json_event_to_js(
                serde_json::json!({ "CoinSolutionRequest": coin_string_to_hex(coin) }),
            ),
            GameSessionEvent::ReceiveError(msg) => {
                json_event_to_js(serde_json::json!({ "ReceiveError": msg }))
            }
            GameSessionEvent::NeedCoinSpend(req) => json_event_to_js(
                serde_json::json!({ "NeedCoinSpend": coin_spend_request_to_js(req) }),
            ),
            GameSessionEvent::ChannelCoinConfirmed => {
                json_event_to_js(serde_json::json!({ "ChannelCoinConfirmed": null }))
            }
            GameSessionEvent::ChannelCreationTimedOut => {
                json_event_to_js(serde_json::json!({ "ChannelCreationTimedOut": null }))
            }
            GameSessionEvent::WatchCoin { .. } => Err(types::Error::StrErr(
                "WatchCoin should be intercepted before JS event serialization".to_string(),
            )),
            GameSessionEvent::RetireGameCoin(_) => Err(types::Error::StrErr(
                "RetireGameCoin should be intercepted before JS event serialization".to_string(),
            )),
        }
    }

    #[cfg(test)]
    mod drain_event_tests {
        use super::*;

        #[test]
        fn leaked_outbound_transaction_fails_before_js_serialization() {
            let event = GameSessionEvent::OutboundTransaction(
                chia_gaming::session_phases::effects::TransactionSubmission::already_paid(
                    SpendBundle {
                        name: None,
                        spends: Vec::new(),
                    },
                    None,
                ),
            );

            let err = game_session_event_to_js(&event).expect_err("transaction must not leak");
            assert!(format!("{err:?}").contains("OutboundTransaction should be intercepted"));
        }
    }

    /// Build the JS-facing event array for a drained [`ManagerDrain`].
    ///
    /// The [`TransactionManager`] intercepts `OutboundTransaction` and
    /// `WatchCoin` events; the hosting layer retrieves those via
    /// [`drain_submissions`] and `watchCoins` respectively. Only the remaining
    /// events (notifications, messages, coin-solution requests, etc.) are
    /// surfaced in `events`.
    fn collect_drain_events(drain: &ManagerDrain) -> Result<js_sys::Array, types::Error> {
        let events = js_sys::Array::new();
        for event in &drain.events {
            events.push(&game_session_event_to_js(event)?);
        }
        Ok(events)
    }

    pub(super) fn channel_output_to_js(output: &ChannelOutput) -> Result<JsValue, types::Error> {
        manager_drain_to_js(
            &output.drain,
            output.command.clone(),
            output.terminal,
            output.action_succeeded,
        )
    }

    fn manager_drain_to_js(
        drain: &ManagerDrain,
        pending_terminal: Option<TerminalHandoffCommand>,
        terminal: bool,
        action_succeeded: bool,
    ) -> Result<JsValue, types::Error> {
        let events = collect_drain_events(drain)?;
        let watch_coins =
            serde_wasm_bindgen::to_value(&watch_coin_entries_from_coins(&drain.watch_coins))
                .map_err(|e| types::Error::StrErr(e.to_string()))?;
        let unwatch_coins =
            serde_wasm_bindgen::to_value(&watch_coin_entries_from_coins(&drain.unwatch_coins))
                .map_err(|e| types::Error::StrErr(e.to_string()))?;
        let obj = js_sys::Object::new();
        let _ = js_sys::Reflect::set(&obj, &"events".into(), &events);
        let _ = js_sys::Reflect::set(&obj, &"watchCoins".into(), &watch_coins);
        let _ = js_sys::Reflect::set(&obj, &"unwatchCoins".into(), &unwatch_coins);
        let _ = js_sys::Reflect::set(&obj, &"actionSucceeded".into(), &action_succeeded.into());
        let disposition = js_sys::Object::new();
        match pending_terminal {
            None if !terminal => {
                let _ = js_sys::Reflect::set(&disposition, &"kind".into(), &"active".into());
            }
            Some(command) => {
                let _ = js_sys::Reflect::set(
                    &disposition,
                    &"kind".into(),
                    &"await-outbound-terminal".into(),
                );
                let _ = js_sys::Reflect::set(
                    &disposition,
                    &"command".into(),
                    &terminal_handoff_command_to_js(&command),
                );
            }
            None => {
                let _ = js_sys::Reflect::set(&disposition, &"kind".into(), &"terminal".into());
            }
        }
        let _ = js_sys::Reflect::set(&obj, &"disposition".into(), &disposition);
        Ok(obj.into())
    }

    fn check_for_hex(hex_with_prefix: &str) -> Result<Vec<u8>, JsValue> {
        if let Some(stripped) = hex_with_prefix.strip_prefix("0x") {
            return hex::decode(stripped).into_js();
        }

        hex::decode(hex_with_prefix).into_js()
    }

    fn spend_bundle_from_clvm_hex(spend: &str) -> Result<SpendBundle, JsValue> {
        let mut allocator = AllocEncoder::new();
        let spend_bytes = hex::decode(spend).into_js()?;
        let spend_program = Program::from_bytes(&spend_bytes).into_js()?;
        let spend_node = spend_program.to_nodeptr(&mut allocator).into_js()?;
        SpendBundle::from_clvm(&allocator, spend_node).into_js()
    }

    #[wasm_bindgen]
    pub fn convert_spend_to_coinset_org(spend: &str) -> Result<JsValue, JsValue> {
        let spend = spend_bundle_from_clvm_hex(spend)?;
        serde_wasm_bindgen::to_value(&spend_bundle_to_coinset_js(&spend)?).into_js()
    }

    #[wasm_bindgen]
    pub fn convert_coinset_to_coin_string(
        parent_coin_info: &str,
        puzzle_hash: &str,
        amount: u64,
    ) -> Result<String, JsValue> {
        let parent_coin_bytes = check_for_hex(parent_coin_info)?;
        let puzzle_hash_bytes = check_for_hex(puzzle_hash)?;
        let parent_coin_info_hash = Hash::from_slice(&parent_coin_bytes).into_js()?;
        let puzzle_hash_hash = Hash::from_slice(&puzzle_hash_bytes).into_js()?;
        let coin_string = CoinString::from_parts(
            &CoinID::new(parent_coin_info_hash),
            &PuzzleHash::from_hash(puzzle_hash_hash),
            &Amount::new(amount),
        );
        let coin_string_bytes = coin_string.to_bytes();
        Ok(hex::encode(coin_string_bytes))
    }

    #[derive(Deserialize)]
    struct JsWalletCoin {
        parent_coin_info: String,
        puzzle_hash: String,
        amount: String,
    }

    #[derive(Deserialize)]
    struct JsWalletCoinCandidate {
        coin: JsWalletCoin,
        puzzle_reveal: String,
    }

    #[derive(Deserialize)]
    #[serde(tag = "kind", rename_all = "lowercase")]
    enum JsWalletSpendPurpose {
        Funding {
            amount: String,
            conditions: Vec<JsRawCoinCondition>,
            max_height: Option<String>,
        },
        Fee {
            fee: String,
            target_coin_id: String,
        },
    }

    #[derive(Deserialize)]
    struct JsWalletSpendRequest {
        coins: Vec<JsWalletCoinCandidate>,
        change_puzzle_hash: String,
        purpose: JsWalletSpendPurpose,
    }

    fn parse_decimal_u64(value: &str, field: &str) -> Result<u64, JsValue> {
        value
            .parse::<u64>()
            .map_err(|e| js_error(&format!("invalid {field} {value:?}: {e}")))
    }

    fn parse_hash32(value: &str) -> Result<Hash, JsValue> {
        Hash::from_slice(&check_for_hex(value)?).into_js()
    }

    fn wallet_coin_candidates(
        coins: &[JsWalletCoinCandidate],
    ) -> Result<Vec<WalletCoinCandidate>, JsValue> {
        coins
            .iter()
            .map(|candidate| {
                Ok(WalletCoinCandidate {
                    coin: CoinString::from_parts(
                        &CoinID::new(parse_hash32(&candidate.coin.parent_coin_info)?),
                        &PuzzleHash::from_hash(parse_hash32(&candidate.coin.puzzle_hash)?),
                        &Amount::new(parse_decimal_u64(&candidate.coin.amount, "coin amount")?),
                    ),
                    puzzle: Puzzle::from_bytes(&check_for_hex(&candidate.puzzle_reveal)?)
                        .into_js()?,
                })
            })
            .collect()
    }

    /// Decimal total of the coins in `coins_json` (a `JsWalletCoinCandidate`
    /// array) that `build_wallet_spend` can spend.
    #[wasm_bindgen]
    pub fn spendable_standard_total(coins_json: &str) -> Result<String, JsValue> {
        let coins: Vec<JsWalletCoinCandidate> = serde_json::from_str(coins_json)
            .map_err(|e| js_error(&format!("bad wallet coin list json: {e}")))?;
        let mut allocator = AllocEncoder::new();
        let total = chia_gaming::wallet_spend::spendable_standard_total(
            &mut allocator,
            wallet_coin_candidates(&coins)?,
        )
        .into_js()?;
        Ok(total.to_string())
    }

    /// Select standard-puzzle inputs from a signer-only wallet's coin list and
    /// build the unsigned funding or fee spends it must sign. Returns coinset
    /// JSON whose `coin_spends` go to the wallet for signing.
    #[wasm_bindgen]
    pub fn build_wallet_spend(request_json: &str) -> Result<String, JsValue> {
        let request: JsWalletSpendRequest = serde_json::from_str(request_json)
            .map_err(|e| js_error(&format!("bad wallet spend request json: {e}")))?;
        let candidates = wallet_coin_candidates(&request.coins)?;
        let purpose = match request.purpose {
            JsWalletSpendPurpose::Funding {
                amount,
                conditions,
                max_height,
            } => WalletSpendPurpose::Funding {
                amount: parse_decimal_u64(&amount, "funding amount")?,
                conditions: conditions
                    .iter()
                    .map(|condition| {
                        Ok(RawCoinCondition {
                            opcode: condition.opcode,
                            args: condition
                                .args
                                .iter()
                                .map(|arg| check_for_hex(arg))
                                .collect::<Result<Vec<_>, JsValue>>()?,
                        })
                    })
                    .collect::<Result<Vec<_>, JsValue>>()?,
                max_height: max_height
                    .map(|height| parse_decimal_u64(&height, "max height"))
                    .transpose()?,
            },
            JsWalletSpendPurpose::Fee {
                fee,
                target_coin_id,
            } => WalletSpendPurpose::Fee {
                fee: parse_decimal_u64(&fee, "fee")?,
                target: CoinID::new(parse_hash32(&target_coin_id)?),
            },
        };
        let change_puzzle_hash = PuzzleHash::from_hash(parse_hash32(&request.change_puzzle_hash)?);
        let mut allocator = AllocEncoder::new();
        let spends =
            build_unsigned_wallet_spends(&mut allocator, candidates, &purpose, &change_puzzle_hash)
                .into_js()?;
        let unsigned = spend_bundle_to_coinset_js(&SpendBundle { name: None, spends })?;
        let mut unsigned = serde_json::to_value(&unsigned)
            .map_err(|e| js_error(&format!("wallet spend serialization failed: {e}")))?;
        // Amounts go out as decimal strings, like the request's: JSON.parse
        // rounds integers above 2^53 before any reviver sees them.
        if let Some(coin_spends) = unsigned["coin_spends"].as_array_mut() {
            for coin_spend in coin_spends {
                let amount = coin_spend["coin"]["amount"].to_string();
                coin_spend["coin"]["amount"] = serde_json::Value::String(amount);
            }
        }
        Ok(unsigned.to_string())
    }

    #[wasm_bindgen]
    pub fn convert_chia_public_key_to_puzzle_hash(public_key: &str) -> Result<String, JsValue> {
        let mut allocator = AllocEncoder::new();
        let public_key_bytes = check_for_hex(public_key)?;
        let pubkey = PublicKey::from_slice(&public_key_bytes).into_js()?;
        let puzzle_hash = puzzle_hash_for_pk(&mut allocator, &pubkey).into_js()?;
        Ok(hex::encode(puzzle_hash.bytes()))
    }

    #[wasm_bindgen]
    pub fn sha256bytes(bytes_str: &str) -> Result<JsValue, JsValue> {
        let hashed = hex::encode(Sha256Input::Bytes(bytes_str.as_bytes()).hash().bytes());
        serde_wasm_bindgen::to_value(&hashed).into_js()
    }

    #[wasm_bindgen]
    pub fn test_two_spend_aggregate_signature_validation() -> Result<(), JsValue> {
        fn make_spend(
            allocator: &mut AllocEncoder,
            tag: u8,
            private_key: &PrivateKey,
            raw_message: &[u8],
        ) -> Result<(CoinSpend, Aggsig), types::Error> {
            let public_key = private_to_public_key(private_key);
            let message = Node(
                allocator
                    .encode_atom(clvm_traits::Atom::Borrowed(raw_message))
                    .map_err(|err| types::Error::StrErr(format!("{err:?}")))?,
            );
            let conditions = ((50_u8, (public_key, (message, ()))), ())
                .to_clvm(allocator)
                .map_err(|err| types::Error::StrErr(format!("{err:?}")))?;
            let puzzle: Puzzle = conditions.to_quoted_program(allocator)?.into();
            let coin = CoinString::from_parts(
                &CoinID::new(Hash::from_bytes([tag; 32])),
                &puzzle.sha256tree(allocator),
                &Amount::new(1),
            );
            let additional_data =
                Hash::from_bytes(chia_gaming::common::constants::AGG_SIG_ME_ADDITIONAL_DATA);
            let signature = sign_agg_sig_me(
                private_key,
                raw_message,
                &coin.to_coin_id(),
                &additional_data,
            );
            Ok((
                CoinSpend {
                    coin,
                    bundle: Spend {
                        puzzle,
                        solution: Program::nil().into(),
                        signature: Aggsig::default(),
                    },
                },
                signature,
            ))
        }

        let mut allocator = AllocEncoder::new();
        let key_a = PrivateKey::from_bytes(&[1; 32]).into_js()?;
        let key_b = PrivateKey::from_bytes(&[2; 32]).into_js()?;
        let (mut spend_a, signature_a) =
            make_spend(&mut allocator, 1, &key_a, b"message A").into_js()?;
        let (spend_b, signature_b) =
            make_spend(&mut allocator, 2, &key_b, b"message B").into_js()?;
        spend_a.bundle.signature = signature_a.aggregate(&signature_b);
        SpendBundle {
            name: None,
            spends: vec![spend_a, spend_b],
        }
        .validate_consensus(
            &Hash::from_bytes(chia_gaming::common::constants::AGG_SIG_ME_ADDITIONAL_DATA),
            1,
        )
        .into_js()
    }
    #[wasm_bindgen]
    impl PeerProtocol {
        pub fn serialize(&self) -> Result<js_sys::Uint8Array, JsValue> {
            self.with_game(move |cradle: &mut Channel| {
                let bytes =
                    bencodex::to_vec(&cradle).map_err(|e| types::Error::StrErr(e.to_string()))?;
                Ok(js_sys::Uint8Array::from(bytes.as_slice()))
            })
        }

        /// Durable watched-coin snapshot for seeding host polling after attach or
        /// restore.
        pub fn snapshot_watched_coins(&self) -> Result<JsValue, JsValue> {
            let result =
                self.with_game(move |cradle: &mut Channel| Ok(watch_coin_entries(cradle)))?;
            serde_wasm_bindgen::to_value(&result).map_err(|e| JsValue::from_str(&e.to_string()))
        }

        /// Durable outstanding puzzle/solution requests. The browser uses this
        /// snapshot to rebuild nonpersistent delivery after live lease replacement
        /// and provider reconnection without inventing a second request journal.
        pub fn snapshot_pending_coin_solution_requests(&self) -> Result<JsValue, JsValue> {
            let result = self.with_game(move |cradle: &mut Channel| {
                Ok(cradle
                    .cradle
                    .snapshot_pending_coin_solution_requests()
                    .iter()
                    .map(coin_string_to_hex)
                    .collect::<Vec<_>>())
            })?;
            serde_wasm_bindgen::to_value(&result).map_err(|e| JsValue::from_str(&e.to_string()))
        }

        /// Typed submissions captured by the manager. The bundle remains opaque to
        /// the host; Rust supplies the complete provider request when a fee source
        /// is needed.
        pub fn drain_submissions(&self) -> Result<JsValue, JsValue> {
            self.with_game(move |cradle: &mut Channel| {
                cradle.cradle.apply_working_copy_transaction(
                    &mut cradle.allocator,
                    |working, _allocator| {
                        let drained = working.drain_submissions()?;
                        let submissions = drained
                            .submissions
                            .iter()
                            .map(|submission| JsTransactionSubmission {
                                id: submission.id.to_string(),
                                attempt_token: submission.attempt_token.to_string(),
                                predecessor_attempt_token: submission
                                    .predecessor_attempt_token
                                    .map(|token| token.to_string()),
                                relationship: match submission.relationship {
                                    SubmissionAttemptRelationship::Initial => "initial",
                                    SubmissionAttemptRelationship::Exact => "exact",
                                    SubmissionAttemptRelationship::NewerFeeBearing => {
                                        "newer-fee-bearing"
                                    }
                                    SubmissionAttemptRelationship::Other => "other",
                                },
                                bundle: spend_bundle_to_js(&submission.bundle),
                                fee_request: match &submission.fee_intent {
                                    SubmissionFeeIntent::Attach { target, amount, .. } => {
                                        Some(JsFeeRequest {
                                            target: hex::encode(target.bytes()),
                                            amount: amount.to_u64().to_string(),
                                        })
                                    }
                                    SubmissionFeeIntent::AlreadyPaid
                                    | SubmissionFeeIntent::NoFeeConfigured => None,
                                },
                            })
                            .collect::<Vec<_>>();
                        let retired_submission_ids = working
                            .drain_retired_submission_ids()
                            .into_iter()
                            .map(|id| id.to_string())
                            .collect();
                        let fee_retirements = working
                            .drain_fee_retirements()
                            .into_iter()
                            .map(|retirement| JsFeeRetirement {
                                id: retirement.id.to_string(),
                                fee_spent: retirement.fee_spent,
                            })
                            .collect();
                        let failures = drained
                            .failures
                            .into_iter()
                            .map(|failure| JsSubmissionDrainFailure {
                                candidate_index: failure.candidate_index.to_string(),
                                retained_submission_id: failure
                                    .retained_submission_id
                                    .map(|id| id.to_string()),
                                candidate_submission_id: failure
                                    .candidate_submission_id
                                    .map(|id| id.to_string()),
                                intent_fingerprint: failure
                                    .intent_fingerprint
                                    .map(|fingerprint| hex::encode(fingerprint.bytes())),
                                stage: match failure.stage {
                                    SubmissionDrainFailureStage::Fingerprint => "fingerprint",
                                    SubmissionDrainFailureStage::RetainedState => "retained-state",
                                    SubmissionDrainFailureStage::ExpectedOutputs => {
                                        "expected-outputs"
                                    }
                                    SubmissionDrainFailureStage::SubmissionId => "submission-id",
                                },
                                message: failure.message,
                                rust_context: failure.rust_context,
                            })
                            .collect();
                        serde_wasm_bindgen::to_value(&JsSubmissionDrain {
                            submissions,
                            retired_submission_ids,
                            fee_retirements,
                            failures,
                        })
                        .map_err(|error| {
                            types::Error::StrErr(format!(
                                "failed to convert transaction submission drain: {error}"
                            ))
                        })
                    },
                )
            })
        }

        pub fn configure_submission_fee(&self, amount: &str) -> Result<(), JsValue> {
            let amount = amount
                .parse::<u64>()
                .map_err(|e| JsValue::from_str(&format!("invalid submission fee: {e}")))?;
            self.with_game(move |cradle: &mut Channel| {
                cradle.cradle.configure_fee(FeeConfiguration {
                    amount: Amount::new(amount),
                    attachment_failure_policy: AttachmentFailurePolicy::SubmitWithoutFee,
                });
                Ok(())
            })
        }

        pub fn acknowledge_submission_attempt(
            &self,
            attempt_token: &str,
        ) -> Result<String, JsValue> {
            let token = attempt_token
                .parse::<u64>()
                .map_err(|e| JsValue::from_str(&format!("invalid delivery attempt token: {e}")))?;
            self.with_game(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .acknowledge_submission_attempt(token)
                    .map(attempt_status_to_js)
            })
        }

        pub fn reject_submission_attempt(&self, attempt_token: &str) -> Result<String, JsValue> {
            let token = attempt_token
                .parse::<u64>()
                .map_err(|e| JsValue::from_str(&format!("invalid delivery attempt token: {e}")))?;
            self.with_game(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .stop_submission_attempt(token)
                    .map(attempt_status_to_js)
            })
        }

        pub fn abandon_submission_attempt(&self, attempt_token: &str) -> Result<String, JsValue> {
            let token = attempt_token
                .parse::<u64>()
                .map_err(|e| JsValue::from_str(&format!("invalid delivery attempt token: {e}")))?;
            self.with_game(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .abandon_submission_attempt(token)
                    .map(attempt_status_to_js)
            })
        }

        pub fn submission_attempt_unavailable(
            &self,
            attempt_token: &str,
        ) -> Result<String, JsValue> {
            let token = attempt_token
                .parse::<u64>()
                .map_err(|e| JsValue::from_str(&format!("invalid delivery attempt token: {e}")))?;
            self.with_game(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .stop_submission_attempt(token)
                    .map(attempt_status_to_js)
            })
        }

        pub fn relinquish_submission_attempt(
            &self,
            attempt_token: &str,
        ) -> Result<String, JsValue> {
            let token = attempt_token
                .parse::<u64>()
                .map_err(|e| JsValue::from_str(&format!("invalid delivery attempt token: {e}")))?;
            self.with_game(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .relinquish_submission_attempt(token)
                    .map(attempt_status_to_js)
            })
        }

        /// Signal that raw height and every required watched-coin observation form
        /// one coherent fresh snapshot. Rust chooses exact replay versus fee upgrade.
        pub fn chain_snapshot_ready(&self) -> Result<(), JsValue> {
            self.with_game(move |cradle: &mut Channel| {
                cradle.cradle.chain_snapshot_ready();
                Ok(())
            })
        }

        pub fn request_fee_upgrades(&self) -> Result<(), JsValue> {
            self.with_game(move |cradle: &mut Channel| {
                cradle.cradle.request_fee_upgrades();
                Ok(())
            })
        }

        /// Report the latest confirmed height and raw per-coin chain state to the
        /// manager, which computes the created/deleted diff internally and feeds the
        /// inner cradle.
        pub fn report_coin_states(
            &self,
            height: u64,
            records: JsValue,
        ) -> Result<JsValue, JsValue> {
            let js_records: Vec<JsCoinStateRecord> =
                serde_wasm_bindgen::from_value(records).into_js()?;
            let mut records = Vec::with_capacity(js_records.len());
            for r in &js_records {
                records.push(CoinStateRecord {
                    coin: hex_to_coinstring(&r.coin).into_js()?,
                    created_height: r.created_height,
                    spent_height: r.spent_height,
                });
            }
            self.with_game(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .report_coin_states(&mut cradle.allocator, height, &records)
            })?;
            self.with_game_drain(|_| Ok(()))
        }

        /// Advance protocol clocks from a confirmed peak without claiming that an
        /// empty coin list is an authoritative watched-coin snapshot.
        pub fn report_height(&self, height: u64) -> Result<JsValue, JsValue> {
            self.with_game(move |cradle: &mut Channel| {
                cradle.cradle.report_height(&mut cradle.allocator, height)
            })?;
            self.with_game_drain(|_| Ok(()))
        }

        pub fn start_handshake(&self, opening_fee: &str) -> Result<JsValue, JsValue> {
            let fee = opening_fee
                .parse::<u64>()
                .map(Amount::new)
                .map_err(|e| JsValue::from_str(&format!("invalid opening fee: {e}")))?;
            self.with_game_drain(move |cradle: &mut Channel| {
                cradle.cradle.start_handshake(&mut cradle.allocator, fee)
            })
        }

        pub fn provide_coin_spend_bundle(&self, bundle: JsValue) -> Result<JsValue, JsValue> {
            let bundle = serde_wasm_bindgen::from_value::<CoinsetSpendBundle>(bundle)
                .map_err(|e| JsValue::from_str(&format!("bad spend bundle: {e}")))?;
            let spend_bundle = coinset_spend_bundle_to_spend_bundle(&bundle).into_js()?;
            let inputs = external_input_coins(&spend_bundle)
                .map_err(|e| JsValue::from_str(&format!("invalid funding inputs: {e:?}")))?;
            let result = self.with_game_drain(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .provide_coin_spend_bundle(&mut cradle.allocator, spend_bundle)
            })?;
            attach_funding_inputs(&result, &inputs)?;
            Ok(result)
        }

        pub fn provide_offer_bech32(&self, offer_bech32: &str) -> Result<JsValue, JsValue> {
            let bundle = decode_offer_to_spend_bundle(offer_bech32)
                .map_err(|e| JsValue::from_str(&format!("offer decode error: {e}")))?;
            let inputs = external_input_coins(&bundle)
                .map_err(|e| JsValue::from_str(&format!("invalid funding inputs: {e:?}")))?;
            let result = self.with_game_drain(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .provide_coin_spend_bundle(&mut cradle.allocator, bundle)
            })?;
            attach_funding_inputs(&result, &inputs)?;
            Ok(result)
        }

        pub fn wallet_callback_failed(&self, reason: &str) -> Result<JsValue, JsValue> {
            let reason = reason.to_string();
            self.with_game_drain(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .wallet_callback_failed(&mut cradle.allocator, reason)
            })
        }

        pub fn finalize_submission_attempt(
            &self,
            attempt_token: &str,
            fee_source: JsValue,
        ) -> Result<JsValue, JsValue> {
            let token = attempt_token
                .parse::<u64>()
                .map_err(|e| JsValue::from_str(&format!("invalid delivery attempt token: {e}")))?;
            let fee_intent = self.with_game(move |cradle: &mut Channel| {
                cradle.cradle.submission_fee_intent_for_attempt(token)
            })?;
            let Some(fee_intent) = fee_intent else {
                return serde_wasm_bindgen::to_value(&JsStaleSubmissionAttempt { status: "stale" })
                    .map_err(|error| JsValue::from_str(&error.to_string()));
            };
            let fee_source =
                (!fee_source.is_undefined() && !fee_source.is_null()).then_some(fee_source);
            let fee_source = match fee_intent {
                SubmissionFeeIntent::Attach { target, amount, .. } => fee_source
                    .ok_or_else(|| "the wallet did not provide a fee source".to_string())
                    .and_then(|value| {
                        serde_wasm_bindgen::from_value::<JsWalletFeeSource>(value)
                            .map_err(|e| format!("bad wallet fee source: {e}"))
                    })
                    .and_then(|source| match source {
                        JsWalletFeeSource::Offer { offer } => decode_offer_to_spend_bundle(&offer)
                            .map_err(|e| format!("fee offer decode error: {e}"))
                            .and_then(|maker_bundle| {
                                normalize_fee_offer_bundle(maker_bundle, amount.to_u64(), &target)
                                    .map_err(|e| format!("fee offer completion error: {e:?}"))
                            }),
                        JsWalletFeeSource::Bundle { bundle } => {
                            coinset_spend_bundle_to_spend_bundle(&bundle)
                                .map_err(|e| format!("fee bundle decode error: {e:?}"))
                        }
                        JsWalletFeeSource::Failure { reason } => Err(reason),
                    })
                    .map(SubmissionFeeSource::Available)
                    .unwrap_or_else(SubmissionFeeSource::Failed),
                SubmissionFeeIntent::AlreadyPaid | SubmissionFeeIntent::NoFeeConfigured => {
                    if fee_source.is_some() {
                        return Err(JsValue::from_str(
                            "fee source supplied for a submission that did not request one",
                        ));
                    }
                    SubmissionFeeSource::NotRequested
                }
            };
            self.with_game(move |cradle: &mut Channel| {
                cradle.cradle.apply_working_copy_transaction(
                    &mut cradle.allocator,
                    move |working, _allocator| {
                        let additional_data = working.cradle().agg_sig_me_additional_data().clone();
                        let Some(finalized) = working.finalize_submission_attempt(
                            token,
                            fee_source,
                            &additional_data,
                            working.last_height(),
                        )?
                        else {
                            return serde_wasm_bindgen::to_value(&JsStaleSubmissionAttempt {
                                status: "stale",
                            })
                            .map_err(|error| {
                                types::Error::StrErr(format!(
                                    "failed to convert stale submission result: {error}"
                                ))
                            });
                        };
                        let bundle =
                            spend_bundle_to_coinset_js(&finalized.bundle).map_err(|error| {
                                types::Error::StrErr(format!(
                                    "failed to convert finalized transaction bundle: {error:?}"
                                ))
                            })?;
                        let result = JsFinalizedSubmission {
                            protocol_bundle: spend_bundle_to_js(&finalized.bundle),
                            bundle,
                            applied_fee: finalized.applied_fee.to_string(),
                            warning: finalized.warning,
                            fee_source_disposition: match finalized.fee_source_disposition {
                                FeeSourceDisposition::Attached => "attached",
                                FeeSourceDisposition::Unused => "unused",
                                FeeSourceDisposition::NotRequested => "not-requested",
                            },
                            variant_fingerprint: hex::encode(finalized.variant_fingerprint.bytes()),
                            should_broadcast: finalized.should_broadcast,
                        };
                        serde_wasm_bindgen::to_value(&result).map_err(|error| {
                            types::Error::StrErr(format!(
                                "failed to convert finalized transaction result: {error}"
                            ))
                        })
                    },
                )
            })
        }

        pub fn get_channel_puzzle_hash(&self) -> Result<JsValue, JsValue> {
            self.with_game(move |cradle: &mut Channel| {
                let ph = cradle.cradle.channel_puzzle_hash();
                match ph {
                    Some(p) => Ok(JsValue::from_str(&hex::encode(p.bytes()))),
                    None => Ok(JsValue::NULL),
                }
            })
        }

        pub fn propose(&self, proposal: JsValue) -> Result<JsValue, JsValue> {
            let proposal: JsGameProposal = serde_wasm_bindgen::from_value(proposal).into_js()?;
            let mut proposal_id = None;
            let result = self.with_game_output(|cradle: &mut Channel| {
                let game_type = parse_game_type_hex(&proposal.game_type)
                    .map_err(|e| types::Error::StrErr(format!("{e:?}")))?;
                let start = GameProposal {
                    sender_is_player_a: proposal.sender_is_player_a,
                    game_type,
                    timeout: Timeout::new(proposal.timeout),
                    parameters: proposal.parameters,
                };
                let id = cradle.cradle.propose(&mut cradle.allocator, &start)?;
                proposal_id = Some(id);
                cradle.collect(true)
            })?;
            js_sys::Reflect::set(
                &result,
                &"id".into(),
                &proposal_id.unwrap().to_string().into(),
            )?;
            Ok(result)
        }

        pub fn accept_proposal(&self, game_id: &str) -> Result<JsValue, JsValue> {
            let proposal_id = string_to_local_proposal_id(game_id)?;
            self.with_game_drain(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .accept_proposal(&mut cradle.allocator, &proposal_id)
            })
        }

        pub fn cancel_proposal(&self, game_id: &str) -> Result<JsValue, JsValue> {
            let proposal_id = string_to_local_proposal_id(game_id)?;
            self.with_game_drain(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .cancel_proposal(&mut cradle.allocator, &proposal_id)
            })
        }

        pub fn make_move_with_entropy_for_testing(
            &self,
            id: &str,
            readable: &[u8],
            new_entropy: &str,
        ) -> Result<JsValue, JsValue> {
            self.make_move_inner(id, readable, Some(new_entropy))
        }

        pub fn make_move(&self, id: &str, readable: &[u8]) -> Result<JsValue, JsValue> {
            self.make_move_inner(id, readable, None)
        }

        /// Submit a cheating move for testing and demonstration purposes.
        /// The mover_share is the amount the victim receives on timeout.
        pub fn cheat(&self, id: &str, mover_share: js_sys::BigInt) -> Result<JsValue, JsValue> {
            let game_id = string_to_game_id(id)?;
            let share = Amount::new(
                String::from(mover_share.to_string(10)?)
                    .parse::<u64>()
                    .map_err(|e| JsValue::from_str(&e.to_string()))?,
            );
            self.with_game_action_drain(
                game_id,
                FailedGameAction::Cheat,
                move |cradle: &mut Channel| {
                    cradle.cradle.cheat(&mut cradle.allocator, &game_id, share)
                },
            )
        }

        /// Pull the protocol-level peer state, rendered as indented text for the
        /// dashboard. This reads directly out of Rust (borrow-safe) rather than
        /// being pushed through notifications.
        pub fn historical_unroll_count(&self) -> Result<Option<u64>, JsValue> {
            self.with_game(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .historical_unroll_count()
                    .map(|count| u32::try_from(count).map(u64::from))
                    .transpose()
                    .map_err(|_| {
                        types::Error::StrErr(
                            "historical unroll count exceeds WASM metric range".to_string(),
                        )
                    })
            })
        }

        /// Labeled coin ids (hex) to show above the protocol state.
        pub fn coins_of_interest(&self) -> Result<JsValue, JsValue> {
            let (coins, pending) = self.with_game(move |cradle: &mut Channel| {
                let coins = cradle
                    .cradle
                    .coins_of_interest()
                    .into_iter()
                    .map(|(kind, coin)| {
                        let remaining = match kind {
                            CoinOfInterest::Unroll | CoinOfInterest::CurrentGame(_) => cradle
                                .cradle
                                .timeout_blocks_remaining(&coin)
                                .and_then(|blocks| u32::try_from(blocks).ok()),
                            _ => None,
                        };
                        (kind, coin.to_coin_id().to_string(), remaining)
                    })
                    .collect::<Vec<_>>();
                // Opening offers can contain expensive ephemeral wallet spends.
                // Their final channel output is already known to the phase.
                let active_inputs = coins
                    .iter()
                    .filter(|(kind, _, _)| *kind != CoinOfInterest::Funding)
                    .map(|(_, id, _)| id.clone())
                    .collect::<Vec<_>>();
                let transitions = cradle.cradle.pending_coin_transitions(&active_inputs)?;
                let mut pending =
                    BTreeMap::<String, BTreeMap<String, Option<CoinOfInterest>>>::new();
                for (input, outputs) in transitions {
                    pending
                        .entry(input.to_coin_id().to_string())
                        .or_default()
                        .extend(outputs.into_iter().map(|output| {
                            let kind = cradle.cradle.pending_channel_change(&input, &output);
                            (output.to_coin_id().to_string(), kind)
                        }));
                }
                // A chain snapshot can retire a submission before the game
                // receives the input's puzzle and solution.
                for (input, output) in cradle.cradle.pending_game_move_coins() {
                    pending
                        .entry(input.to_coin_id().to_string())
                        .or_default()
                        .entry(output.to_coin_id().to_string())
                        .or_insert(None);
                }
                Ok((coins, pending))
            })?;
            let opening = coins
                .iter()
                .any(|(kind, _, _)| *kind == CoinOfInterest::Funding);
            let mut shown_ids: BTreeSet<String> =
                coins.iter().map(|(_, id, _)| id.clone()).collect();
            let mut entries: Vec<JsCoinOfInterest> = coins
                .into_iter()
                .map(|(kind, id, timeout_blocks_remaining)| {
                    let (game_id, game_coin_kind) = match kind {
                        CoinOfInterest::CurrentGame(game_id) => {
                            (Some(game_id.to_string()), Some("current"))
                        }
                        CoinOfInterest::GameReward(game_id) => {
                            (Some(game_id.to_string()), Some("reward"))
                        }
                        _ => (None, None),
                    };
                    let label = if kind == CoinOfInterest::Funding || pending.contains_key(&id) {
                        format!("{} (input)", kind.label())
                    } else if opening && kind == CoinOfInterest::Channel {
                        format!("{} (expected output)", kind.label())
                    } else {
                        kind.label()
                    };
                    JsCoinOfInterest {
                        label,
                        id,
                        game_id,
                        game_coin_kind,
                        timeout_blocks_remaining,
                    }
                })
                .collect();
            let mut expected = Vec::new();
            for entry in &entries {
                if let Some(outputs) = pending.get(&entry.id) {
                    for (id, kind) in outputs {
                        if shown_ids.insert(id.clone()) {
                            expected.push(JsCoinOfInterest {
                                label: match kind {
                                    Some(kind) => format!("{} (expected output)", kind.label()),
                                    None => format!(
                                        "Expected output from {}",
                                        entry.label.trim_end_matches(" (input)")
                                    ),
                                },
                                id: id.clone(),
                                game_id: entry.game_id.clone(),
                                game_coin_kind: entry.game_coin_kind,
                                timeout_blocks_remaining: None,
                            });
                        }
                    }
                }
            }
            entries.extend(expected);
            serde_wasm_bindgen::to_value(&entries).into_js()
        }

        #[wasm_bindgen(js_name = acceptSettlement)]
        pub fn accept_settlement(&self, id: &str) -> Result<JsValue, JsValue> {
            let game_id = string_to_game_id(id)?;
            self.with_game_action_drain(
                game_id,
                FailedGameAction::AcceptSettlement,
                move |cradle: &mut Channel| {
                    cradle
                        .cradle
                        .accept_settlement(&mut cradle.allocator, &game_id)
                },
            )
        }

        pub fn shut_down(&self) -> Result<JsValue, JsValue> {
            self.with_game_drain(move |cradle: &mut Channel| {
                cradle.cradle.shut_down(&mut cradle.allocator)
            })
        }

        pub fn abandon(&self) -> Result<JsValue, JsValue> {
            self.with_game_drain(move |cradle: &mut Channel| cradle.cradle.abandon())
        }

        pub fn go_on_chain(&self) -> Result<JsValue, JsValue> {
            self.with_game_drain(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .go_on_chain(&mut cradle.allocator, false)
                    .map(|_| ())
            })
        }

        pub fn report_puzzle_and_solution(
            &self,
            coin_hex: &str,
            puzzle_hex: Option<String>,
            solution_hex: Option<String>,
        ) -> Result<JsValue, JsValue> {
            let coin_bytes = hex::decode(coin_hex).into_js()?;
            let coin = CoinString::from_bytes(&coin_bytes);

            let puzzle_program = puzzle_hex
                .map(|h| Program::from_hex(&h))
                .transpose()
                .into_js()?;
            let solution_program = solution_hex
                .map(|h| Program::from_hex(&h))
                .transpose()
                .into_js()?;

            let ps_pair = match (&puzzle_program, &solution_program) {
                (Some(p), Some(s)) => Some((p, s)),
                _ => None,
            };

            self.with_game_drain(move |cradle: &mut Channel| {
                cradle
                    .cradle
                    .report_puzzle_and_solution(&mut cradle.allocator, &coin, ps_pair)
            })
        }
    }

    impl PeerProtocol {
        fn make_move_inner(
            &self,
            id: &str,
            readable: &[u8],
            entropy: Option<&str>,
        ) -> Result<JsValue, JsValue> {
            let game_id = string_to_game_id(id)?;
            let readable_move = ReadableMove::from_program(std::rc::Rc::new(
                Program::from_bytes(readable).into_js()?,
            ));
            let new_entropy = if let Some(e) = entropy {
                Some(Hash::from_slice(&hex::decode(e).into_js()?).into_js()?)
            } else {
                None
            };
            self.with_game_output(move |channel| {
                let entropy = new_entropy.unwrap_or_else(|| channel.rng.0.random());
                channel.action(Some((game_id, FailedGameAction::MakeMove)), |channel| {
                    channel.cradle.make_move(
                        &mut channel.allocator,
                        &game_id,
                        readable_move,
                        entropy,
                    )
                })
            })
        }

        fn with_game_drain<F>(&self, f: F) -> Result<JsValue, JsValue>
        where
            F: FnOnce(&mut Channel) -> Result<(), types::Error>,
        {
            self.with_game_drain_context(None, f)
        }

        fn with_game_action_drain<F>(
            &self,
            game_id: GameID,
            action: FailedGameAction,
            f: F,
        ) -> Result<JsValue, JsValue>
        where
            F: FnOnce(&mut Channel) -> Result<(), types::Error>,
        {
            self.with_game_drain_context(Some((game_id, action)), f)
        }

        fn with_game_drain_context<F>(
            &self,
            action_context: Option<(GameID, FailedGameAction)>,
            f: F,
        ) -> Result<JsValue, JsValue>
        where
            F: FnOnce(&mut Channel) -> Result<(), types::Error>,
        {
            self.with_game_output(move |channel| channel.action(action_context, f))
        }
    }
}
