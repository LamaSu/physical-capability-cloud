import type Database from "better-sqlite3";
import { upgradeSeededGovernanceRows } from "./seed/governance.js";

/**
 * Creates all tables using raw SQL via better-sqlite3.
 * This avoids needing drizzle-kit at runtime.
 */
export function migrateDatabase(sqlite: Database.Database): void {
  // Disable FK enforcement — we handle referential integrity at the application layer.
  // This prevents insert failures when tables reference kernels that haven't been seeded yet.
  sqlite.pragma("foreign_keys = OFF");

  sqlite.exec(`CREATE TABLE IF NOT EXISTS feature_switches (
    name TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL,
    updated_by TEXT
  )`);
  const seedFeature = sqlite.prepare(
    "INSERT OR IGNORE INTO feature_switches (name, enabled, updated_at, updated_by) VALUES (?, ?, ?, NULL)",
  );
  const featureSeedTime = new Date().toISOString();
  for (const name of [
    "key_minting", "signups", "sign_in", "onboard_chat", "device_identify",
    "onboard_analysis", "commentary", "request_planner", "job_submission",
  ]) {
    seedFeature.run(name, name === "key_minting" ? 0 : 1, featureSeedTime);
  }

  sqlite.exec(`
    -- ── Kernels ──────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS shop_kernels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      operator_address TEXT NOT NULL,
      location TEXT NOT NULL,  -- JSON { lat, lng }
      physical_address TEXT NOT NULL,
      max_assurance_tier INTEGER NOT NULL,
      public_key TEXT NOT NULL,
      reputation INTEGER NOT NULL DEFAULT 0,
      total_jobs_completed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      last_heartbeat TEXT NOT NULL,
      version TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kernel_devices (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL ,
      type TEXT NOT NULL,
      model TEXT NOT NULL,
      firmware TEXT NOT NULL,
      status TEXT NOT NULL,
      contributes_to_capabilities TEXT NOT NULL,  -- JSON string[]
      last_updated TEXT NOT NULL,
      adapter_type TEXT,                          -- "octoprint" | "modbus" | "opcua" | "sila" | "generic-http" | NULL
      adapter_config TEXT,                        -- JSON adapter-specific config
      capabilities TEXT,                          -- JSON string[] of capability IDs
      health_status TEXT NOT NULL DEFAULT 'unknown',  -- "healthy" | "degraded" | "offline" | "unknown"
      last_health_check INTEGER                   -- unix timestamp
    );

    -- ── Capabilities ─────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS capabilities (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL ,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      materials TEXT NOT NULL,  -- JSON string[]
      tolerances TEXT,  -- JSON
      envelope TEXT,  -- JSON
      assurance_tiers TEXT NOT NULL,  -- JSON number[]
      pricing TEXT NOT NULL,  -- JSON
      availability TEXT NOT NULL,  -- JSON
      location TEXT NOT NULL,  -- JSON { lat, lng }
      queue_depth INTEGER NOT NULL DEFAULT 0,
      tags TEXT  -- JSON string[]
    );

    -- ── Jobs ─────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      step_id TEXT NOT NULL,
      cwm_id TEXT NOT NULL,
      capability_id TEXT NOT NULL REFERENCES capabilities(id),
      kernel_id TEXT NOT NULL ,
      status TEXT NOT NULL,
      assigned_devices TEXT NOT NULL,  -- JSON string[]
      started_at TEXT,
      completed_at TEXT,
      progress INTEGER NOT NULL DEFAULT 0,
      evidence_bundle_id TEXT,
      parameters TEXT,
      assurance_tier INTEGER
    );

    -- ── Evidence ─────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS evidence_bundles (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      step_id TEXT NOT NULL,
      kernel_id TEXT NOT NULL ,
      assurance_tier INTEGER NOT NULL,
      bundle_hash TEXT NOT NULL,
      kernel_signature TEXT NOT NULL,  -- JSON
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS evidence_events (
      id TEXT PRIMARY KEY,
      bundle_id TEXT NOT NULL REFERENCES evidence_bundles(id),
      type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      source TEXT NOT NULL,  -- JSON
      payload TEXT NOT NULL,  -- JSON
      hash TEXT NOT NULL
    );

    -- ── Settlement ───────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS escrows (
      id TEXT PRIMARY KEY,
      cwm_id TEXT NOT NULL,
      contract_address TEXT NOT NULL,
      payer TEXT NOT NULL,
      total_amount TEXT NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      deadline TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS escrow_milestones (
      id TEXT PRIMARY KEY,
      escrow_id TEXT NOT NULL REFERENCES escrows(id),
      step_id TEXT NOT NULL,
      amount TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence_bundle_hash TEXT,
      verifier_attestation_hash TEXT,
      challenge_window_start TEXT,
      challenge_window_end TEXT,
      bond_amount TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS disputes (
      id TEXT PRIMARY KEY,
      escrow_id TEXT NOT NULL REFERENCES escrows(id),
      milestone_step_id TEXT NOT NULL,
      challenger TEXT NOT NULL,
      challenger_bond TEXT NOT NULL,
      reason TEXT NOT NULL,
      challenger_evidence_hash TEXT,
      status TEXT NOT NULL,
      arbiters TEXT,  -- JSON string[]
      resolution TEXT,  -- JSON
      filed_at TEXT NOT NULL
    );

    -- ── Orchestrator ─────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS transfer_graphs (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL ,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS transfer_nodes (
      id TEXT PRIMARY KEY,
      graph_id TEXT NOT NULL REFERENCES transfer_graphs(id),
      kernel_id TEXT NOT NULL ,
      device_id TEXT,
      label TEXT NOT NULL,
      node_type TEXT NOT NULL,
      capabilities TEXT NOT NULL,  -- JSON string[]
      position TEXT,  -- JSON { x, y, z? }
      metadata TEXT  -- JSON
    );

    CREATE TABLE IF NOT EXISTS transfer_edges (
      id TEXT PRIMARY KEY,
      graph_id TEXT NOT NULL REFERENCES transfer_graphs(id),
      from_node_id TEXT NOT NULL REFERENCES transfer_nodes(id),
      to_node_id TEXT NOT NULL REFERENCES transfer_nodes(id),
      mechanism TEXT NOT NULL,
      transfer_time_ms INTEGER NOT NULL,
      bidirectional INTEGER NOT NULL,
      constraints TEXT,  -- JSON
      transfer_agent_id TEXT,
      automation_level TEXT,
      episode_count INTEGER,
      vla_model_id TEXT,
      vla_success_rate REAL
    );

    CREATE TABLE IF NOT EXISTS samples (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      label TEXT NOT NULL,
      labware_type TEXT NOT NULL,
      current_node_id TEXT NOT NULL REFERENCES transfer_nodes(id),
      status TEXT NOT NULL,
      metadata TEXT,  -- JSON
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sample_movements (
      id TEXT PRIMARY KEY,
      sample_id TEXT NOT NULL REFERENCES samples(id),
      from_node_id TEXT NOT NULL REFERENCES transfer_nodes(id),
      to_node_id TEXT NOT NULL REFERENCES transfer_nodes(id),
      mechanism TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      evidence_hash TEXT
    );

    CREATE TABLE IF NOT EXISTS instrument_workflows (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL ,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS instrument_steps (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL REFERENCES instrument_workflows(id),
      node_id TEXT NOT NULL REFERENCES transfer_nodes(id),
      action TEXT NOT NULL,
      params TEXT NOT NULL,  -- JSON
      estimated_duration_ms INTEGER NOT NULL,
      required_labware TEXT,
      produces_evidence INTEGER NOT NULL,
      depends_on TEXT NOT NULL  -- JSON string[]
    );

    CREATE TABLE IF NOT EXISTS resource_claims (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL REFERENCES transfer_nodes(id),
      claimed_by TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      expires_at TEXT,
      released INTEGER NOT NULL DEFAULT 0,
      released_at TEXT
    );

    -- ── Protocols ────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS protocol_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      version TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      status TEXT NOT NULL,
      tags TEXT NOT NULL,  -- JSON string[]
      required_capabilities TEXT NOT NULL,  -- JSON string[]
      parameters TEXT NOT NULL,  -- JSON
      default_values TEXT NOT NULL,  -- JSON
      estimated_total_duration_ms INTEGER NOT NULL,
      fork_count INTEGER NOT NULL DEFAULT 0,
      run_count INTEGER NOT NULL DEFAULT 0,
      rating REAL,
      forked_from TEXT,
      content_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS protocol_steps (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES protocol_templates(id),
      capability_type TEXT NOT NULL,
      label TEXT NOT NULL,
      action TEXT NOT NULL,
      params TEXT NOT NULL,  -- JSON
      parameter_bindings TEXT,  -- JSON
      estimated_duration_ms INTEGER NOT NULL,
      required_labware TEXT,
      produces_evidence INTEGER NOT NULL,
      depends_on TEXT NOT NULL,  -- JSON string[]
      position TEXT,  -- JSON { x, y }
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS protocol_transfers (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES protocol_templates(id),
      from_step_id TEXT NOT NULL REFERENCES protocol_steps(id),
      to_step_id TEXT NOT NULL REFERENCES protocol_steps(id),
      labware_type TEXT NOT NULL,
      constraints TEXT,  -- JSON
      preferred_automation_level TEXT,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS protocol_forks (
      id TEXT PRIMARY KEY,
      source_template_id TEXT NOT NULL REFERENCES protocol_templates(id),
      source_template_version TEXT NOT NULL,
      forked_by TEXT NOT NULL,
      parameter_overrides TEXT NOT NULL,  -- JSON
      step_overrides TEXT,  -- JSON
      name TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS protocol_runs (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES protocol_templates(id),
      template_version TEXT NOT NULL,
      fork_id TEXT REFERENCES protocol_forks(id),
      kernel_id TEXT NOT NULL ,
      job_id TEXT,
      parameter_values TEXT NOT NULL,  -- JSON
      status TEXT NOT NULL,
      current_step_index INTEGER NOT NULL DEFAULT 0,
      initiated_by TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      error TEXT,
      sample_ids TEXT NOT NULL,  -- JSON string[]
      metadata TEXT,  -- JSON
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS protocol_run_steps (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES protocol_runs(id),
      protocol_step_id TEXT NOT NULL REFERENCES protocol_steps(id),
      node_id TEXT NOT NULL,
      device_id TEXT,
      action TEXT NOT NULL,
      resolved_params TEXT NOT NULL,  -- JSON
      actual_duration_ms INTEGER,
      status TEXT NOT NULL,
      evidence_hash TEXT,
      claim_id TEXT,
      started_at TEXT,
      completed_at TEXT,
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS protocol_run_transfers (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES protocol_runs(id),
      protocol_transfer_id TEXT NOT NULL REFERENCES protocol_transfers(id),
      from_node_id TEXT NOT NULL,
      to_node_id TEXT NOT NULL,
      transfer_agent_id TEXT,
      automation_level TEXT NOT NULL,
      mechanism TEXT NOT NULL,
      episode_recorded INTEGER NOT NULL DEFAULT 0,
      episode_id TEXT,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS automation_statuses (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL ,
      from_node_id TEXT NOT NULL,
      to_node_id TEXT NOT NULL,
      transfer_agent_id TEXT NOT NULL,
      current_level TEXT NOT NULL,
      episode_count INTEGER NOT NULL DEFAULT 0,
      min_episodes_for_training INTEGER NOT NULL,
      vla_model_id TEXT,
      vla_model_name TEXT,
      vla_success_rate REAL,
      advance_threshold REAL NOT NULL,
      last_episode_at TEXT,
      last_trained_at TEXT,
      metadata TEXT,  -- JSON
      UNIQUE(kernel_id, from_node_id, to_node_id)
    );

    CREATE TABLE IF NOT EXISTS transfer_agents (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      agent_ref TEXT NOT NULL,
      label TEXT NOT NULL,
      capabilities TEXT,  -- JSON string[]
      metadata TEXT  -- JSON
    );

    CREATE TABLE IF NOT EXISTS protocol_events (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES protocol_runs(id),
      timestamp TEXT NOT NULL,
      type TEXT NOT NULL,
      step_id TEXT,
      transfer_id TEXT,
      payload TEXT NOT NULL  -- JSON
    );

    -- ── Sensors ──────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS sensor_channel_descriptors (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      kernel_id TEXT NOT NULL ,
      device_id TEXT NOT NULL REFERENCES kernel_devices(id),
      label TEXT NOT NULL,
      data_type TEXT NOT NULL,
      unit TEXT NOT NULL,
      sample_rate_hz REAL NOT NULL,
      range TEXT,  -- JSON { min, max }
      resolution REAL,
      retention_policy TEXT NOT NULL,
      evidence_grade INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sensor_aggregates (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      kernel_id TEXT NOT NULL ,
      device_id TEXT NOT NULL REFERENCES kernel_devices(id),
      window_start TEXT NOT NULL,
      window_end TEXT NOT NULL,
      count INTEGER NOT NULL,
      min REAL NOT NULL,
      max REAL NOT NULL,
      mean REAL NOT NULL,
      stddev REAL,
      unit TEXT NOT NULL,
      job_id TEXT,
      batch_id TEXT
    );

    CREATE TABLE IF NOT EXISTS sensor_anomalies (
      id TEXT PRIMARY KEY,
      timestamp TEXT NOT NULL,
      kernel_id TEXT NOT NULL ,
      device_id TEXT NOT NULL REFERENCES kernel_devices(id),
      channel TEXT NOT NULL,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      value REAL NOT NULL,
      threshold REAL NOT NULL,
      message TEXT NOT NULL,
      job_id TEXT
    );

    -- ── Batches ──────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS batch_manifests (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL ,
      device_id TEXT NOT NULL REFERENCES kernel_devices(id),
      capability_id TEXT NOT NULL REFERENCES capabilities(id),
      status TEXT NOT NULL,
      sealed_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      run_config TEXT NOT NULL,  -- JSON
      method_id TEXT
    );

    CREATE TABLE IF NOT EXISTS sample_slots (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL REFERENCES batch_manifests(id),
      position TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      sample_label TEXT NOT NULL,
      sample_type TEXT,
      status TEXT NOT NULL,
      acquisition_start TEXT,
      acquisition_end TEXT,
      result_hash TEXT,
      result_ref TEXT
    );

    CREATE TABLE IF NOT EXISTS batch_events (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL REFERENCES batch_manifests(id),
      timestamp TEXT NOT NULL,
      type TEXT NOT NULL,
      slot_id TEXT,
      payload TEXT NOT NULL  -- JSON
    );

    -- ── Encryption ───────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS encrypted_evidence_bundles (
      id TEXT PRIMARY KEY,
      bundle_id TEXT NOT NULL REFERENCES evidence_bundles(id),
      bundle_hash TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      encrypted_at TEXT NOT NULL,
      ipfs_cid TEXT,
      ipfs_metadata_cid TEXT,
      filecoin_deal_id TEXT,
      lit_ciphertext TEXT,
      lit_data_to_encrypt_hash TEXT,
      lit_access_conditions TEXT,
      lit_network TEXT
    );

    CREATE TABLE IF NOT EXISTS key_capsules (
      id TEXT PRIMARY KEY,
      encrypted_bundle_id TEXT NOT NULL REFERENCES encrypted_evidence_bundles(id),
      recipient_address TEXT NOT NULL,
      encrypted_key TEXT NOT NULL,
      ephemeral_public_key TEXT NOT NULL,
      access_level TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS access_grants (
      id TEXT PRIMARY KEY,
      bundle_id TEXT NOT NULL REFERENCES evidence_bundles(id),
      granted_by TEXT NOT NULL,
      granted_to TEXT NOT NULL,
      capsule_id TEXT NOT NULL REFERENCES key_capsules(id),
      granted_at TEXT NOT NULL,
      expires_at TEXT,
      revoked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS evidence_commitments (
      id TEXT PRIMARY KEY,
      bundle_hash TEXT NOT NULL,
      commitment_hash TEXT NOT NULL,
      merkle_root TEXT,
      merkle_index INTEGER,
      commitment_timestamp TEXT NOT NULL,
      on_chain_tx_hash TEXT
    );

    CREATE TABLE IF NOT EXISTS zk_proofs (
      id TEXT PRIMARY KEY,
      proof_type TEXT NOT NULL,
      commitment_id TEXT NOT NULL REFERENCES evidence_commitments(id),
      public_inputs TEXT NOT NULL,  -- JSON string[]
      proof TEXT NOT NULL,
      verification_key TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      generated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS commitment_trees (
      id TEXT PRIMARY KEY,
      root TEXT NOT NULL,
      depth INTEGER NOT NULL,
      leaf_count INTEGER NOT NULL,
      leaves TEXT NOT NULL,  -- JSON string[]
      created_at TEXT NOT NULL
    );

    -- ── Logistics ────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS logistics_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      service_types TEXT NOT NULL,  -- JSON string[]
      coverage_area TEXT NOT NULL,  -- JSON
      fleet_capabilities TEXT NOT NULL,  -- JSON
      contact TEXT NOT NULL,  -- JSON
      wallet_address TEXT,
      rating REAL NOT NULL DEFAULT 0,
      completed_jobs INTEGER NOT NULL DEFAULT 0,
      insurance_coverage TEXT NOT NULL,
      insurance_currency TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shipments (
      id TEXT PRIMARY KEY,
      machine_registration_id TEXT,
      equipment_description TEXT NOT NULL,
      provider_id TEXT NOT NULL REFERENCES logistics_providers(id),
      priority TEXT NOT NULL,
      status TEXT NOT NULL,
      origin TEXT NOT NULL,  -- JSON
      destination TEXT NOT NULL,  -- JSON
      current_location TEXT,  -- JSON
      package TEXT NOT NULL,  -- JSON
      quote TEXT,  -- JSON
      pickup_window TEXT NOT NULL,  -- JSON
      estimated_delivery TEXT,
      actual_pickup TEXT,
      actual_delivery TEXT,
      special_instructions TEXT,
      requires_lift_gate INTEGER NOT NULL,
      requires_inside_delivery INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shipment_tracking_events (
      id TEXT PRIMARY KEY,
      shipment_id TEXT NOT NULL REFERENCES shipments(id),
      timestamp TEXT NOT NULL,
      status TEXT NOT NULL,
      location TEXT,  -- JSON
      location_label TEXT,
      message TEXT NOT NULL,
      evidence_photos TEXT,  -- JSON string[]
      signed_by TEXT
    );

    CREATE TABLE IF NOT EXISTS condition_readings (
      id TEXT PRIMARY KEY,
      shipment_id TEXT NOT NULL REFERENCES shipments(id),
      timestamp TEXT NOT NULL,
      temperature REAL,
      humidity REAL,
      shock REAL,
      tilt REAL
    );

    CREATE TABLE IF NOT EXISTS space_bookings (
      id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      space_name TEXT NOT NULL,
      slot_position TEXT,
      machine_registration_id TEXT,
      booking_contact TEXT NOT NULL,
      status TEXT NOT NULL,
      period TEXT NOT NULL,  -- JSON
      pricing_phase TEXT NOT NULL DEFAULT 'free',
      monthly_rate TEXT NOT NULL,
      price_per_sqft_month TEXT,
      sqft INTEGER,
      currency TEXT NOT NULL,
      deposit_amount TEXT,
      requirements TEXT NOT NULL,  -- JSON
      move_in_date TEXT,
      move_out_date TEXT,
      shipment_id TEXT,
      installation_order_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS installation_orders (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL REFERENCES space_bookings(id),
      space_id TEXT NOT NULL,
      machine_registration_id TEXT,
      equipment_description TEXT NOT NULL,
      status TEXT NOT NULL,
      assigned_to TEXT NOT NULL,  -- JSON
      scheduled_date TEXT NOT NULL,
      estimated_duration_hours REAL NOT NULL,
      actual_started_at TEXT,
      actual_completed_at TEXT,
      kernel_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS installation_steps (
      id TEXT PRIMARY KEY,
      installation_order_id TEXT NOT NULL REFERENCES installation_orders(id),
      type TEXT NOT NULL,
      label TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      "order" INTEGER NOT NULL,
      estimated_minutes INTEGER NOT NULL,
      actual_minutes INTEGER,
      started_at TEXT,
      completed_at TEXT,
      completed_by TEXT,
      evidence_photos TEXT,  -- JSON string[]
      notes TEXT,
      requires_signoff INTEGER NOT NULL,
      signed_off_by TEXT
    );

    CREATE TABLE IF NOT EXISTS installation_notes (
      id TEXT PRIMARY KEY,
      installation_order_id TEXT NOT NULL REFERENCES installation_orders(id),
      timestamp TEXT NOT NULL,
      author TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS logistics_timeline_events (
      id TEXT PRIMARY KEY,
      timestamp TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      related_ids TEXT NOT NULL  -- JSON
    );

    -- ── Onboarding ───────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS machine_registrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      manufacturer TEXT NOT NULL,
      model TEXT NOT NULL,
      serial_number TEXT,
      description TEXT,
      photos TEXT NOT NULL,  -- JSON string[]
      capabilities TEXT NOT NULL,  -- JSON
      space_requirements TEXT NOT NULL,  -- JSON
      pricing TEXT NOT NULL,  -- JSON
      operator TEXT NOT NULL,  -- JSON
      compliance_regulations TEXT,  -- T2.3: JSON string[] of regulationIds (optional)
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      submitted_at TEXT,
      approved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS onboarding_documents (
      id TEXT PRIMARY KEY,
      machine_registration_id TEXT NOT NULL REFERENCES machine_registrations(id),
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes TEXT NOT NULL,
      hash TEXT NOT NULL,
      uploaded_at TEXT NOT NULL,
      analysis_status TEXT NOT NULL,
      analysis_result TEXT  -- JSON
    );

    -- ── Marketplace ──────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS equipment_classes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      subcategory TEXT,
      description TEXT NOT NULL,
      common_materials TEXT NOT NULL,  -- JSON string[]
      typical_tolerances TEXT NOT NULL,  -- JSON string[]
      typical_price_range TEXT NOT NULL,  -- JSON
      space_requirements_range TEXT NOT NULL  -- JSON
    );

    CREATE TABLE IF NOT EXISTS hosting_spaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      operator_address TEXT NOT NULL,
      location TEXT NOT NULL,  -- JSON
      address TEXT NOT NULL,
      dimensions TEXT NOT NULL,  -- JSON
      power TEXT NOT NULL,  -- JSON
      amenities TEXT NOT NULL,  -- JSON string[]
      environmental_systems TEXT NOT NULL,  -- JSON string[]
      safety_features TEXT NOT NULL,  -- JSON string[]
      access TEXT NOT NULL,  -- JSON
      monthly_price TEXT NOT NULL,
      currency TEXT NOT NULL,
      available_slots INTEGER NOT NULL,
      total_slots INTEGER NOT NULL,
      rating REAL NOT NULL DEFAULT 0,
      current_machines TEXT  -- JSON string[]
    );

    CREATE TABLE IF NOT EXISTS maintenance_events (
      id TEXT PRIMARY KEY,
      machine_id TEXT NOT NULL,
      type TEXT NOT NULL,
      description TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      completed_at TEXT,
      status TEXT NOT NULL
    );

    -- ── Auth ─────────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      wallet_address TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL,
      user_agent TEXT,
      ip_address TEXT
    );

    -- ── API Keys ──────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      operator_id TEXT NOT NULL,
      name TEXT,
      description TEXT,
      scopes TEXT NOT NULL,
      rate_limit TEXT NOT NULL DEFAULT '1000/hour',
      usage_count TEXT NOT NULL DEFAULT '0',
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      metadata TEXT
    );

    -- ── Story Protocol ────────────────────────────────────────────────────────

    CREATE TABLE IF NOT EXISTS story_ip_registrations (
      ip_id TEXT PRIMARY KEY,
      nft_token_id TEXT NOT NULL,
      license_terms_id TEXT NOT NULL,
      tx_hash TEXT NOT NULL,
      capability_id TEXT,
      csd_url TEXT,
      chain TEXT NOT NULL DEFAULT 'story-aeneid',
      registered_at TEXT NOT NULL,
      FOREIGN KEY (capability_id) REFERENCES capabilities(id)
    );

    CREATE TABLE IF NOT EXISTS story_derivative_links (
      id TEXT PRIMARY KEY,
      parent_ip_id TEXT NOT NULL,
      child_ip_id TEXT NOT NULL,
      license_token_id TEXT NOT NULL,
      job_id TEXT,
      evidence_bundle_hash TEXT,
      tx_hash TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      FOREIGN KEY (parent_ip_id) REFERENCES story_ip_registrations(ip_id),
      FOREIGN KEY (job_id) REFERENCES jobs(id)
    );

    CREATE TABLE IF NOT EXISTS story_royalty_splits (
      id TEXT PRIMARY KEY,
      ip_id TEXT NOT NULL,
      address TEXT NOT NULL,
      role TEXT NOT NULL,
      percentage INTEGER NOT NULL,
      label TEXT NOT NULL,
      FOREIGN KEY (ip_id) REFERENCES story_ip_registrations(ip_id)
    );

    CREATE TABLE IF NOT EXISTS story_revenue_claims (
      id TEXT PRIMARY KEY,
      ip_id TEXT NOT NULL,
      claimer_address TEXT NOT NULL,
      amount TEXT NOT NULL,
      tx_hash TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      FOREIGN KEY (ip_id) REFERENCES story_ip_registrations(ip_id)
    );

    -- ── Sovereign Wealth Fund ─────────────────────────────────────

    CREATE TABLE IF NOT EXISTS swf_participants (
      id TEXT PRIMARY KEY,
      did TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      role TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS swf_epochs (
      id TEXT PRIMARY KEY,
      epoch_number INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      total_accrued TEXT NOT NULL DEFAULT '0',
      total_distributed TEXT NOT NULL DEFAULT '0',
      allocation_strategy TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      participant_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS swf_accruals (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      gross_amount TEXT NOT NULL,
      accrual_bps INTEGER NOT NULL,
      accrual_amount TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USDC',
      chain TEXT NOT NULL,
      accrued_at TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      FOREIGN KEY (epoch_id) REFERENCES swf_epochs(id)
    );

    CREATE TABLE IF NOT EXISTS swf_contribution_scores (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      job_volume REAL NOT NULL DEFAULT 0,
      reputation_score REAL NOT NULL DEFAULT 0,
      uptime_or_activity REAL NOT NULL DEFAULT 0,
      tenure_factor REAL NOT NULL DEFAULT 0,
      governance_participation REAL NOT NULL DEFAULT 0,
      total_score REAL NOT NULL DEFAULT 0,
      share_of_epoch REAL NOT NULL DEFAULT 0,
      FOREIGN KEY (participant_id) REFERENCES swf_participants(id),
      FOREIGN KEY (epoch_id) REFERENCES swf_epochs(id)
    );

    CREATE TABLE IF NOT EXISTS swf_dividend_claims (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      amount TEXT NOT NULL,
      chain TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      tx_hash TEXT,
      claimed_at TEXT,
      FOREIGN KEY (participant_id) REFERENCES swf_participants(id),
      FOREIGN KEY (epoch_id) REFERENCES swf_epochs(id)
    );

    CREATE TABLE IF NOT EXISTS swf_proposals (
      id TEXT PRIMARY KEY,
      proposer TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      proposed_strategy TEXT NOT NULL,
      voting_start TEXT NOT NULL,
      voting_end TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      yes_votes REAL NOT NULL DEFAULT 0,
      no_votes REAL NOT NULL DEFAULT 0,
      total_voters INTEGER NOT NULL DEFAULT 0,
      quorum_required REAL NOT NULL DEFAULT 0.3,
      created_at TEXT NOT NULL,
      FOREIGN KEY (proposer) REFERENCES swf_participants(id)
    );

    CREATE TABLE IF NOT EXISTS swf_votes (
      id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL,
      participant_id TEXT NOT NULL,
      vote TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 0,
      voted_at TEXT NOT NULL,
      FOREIGN KEY (proposal_id) REFERENCES swf_proposals(id),
      FOREIGN KEY (participant_id) REFERENCES swf_participants(id)
    );

    -- ── Operator Policies ──────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS operator_policies (
      kernel_id TEXT PRIMARY KEY ,
      policy TEXT NOT NULL,       -- JSON OperatorPolicy
      updated_at TEXT NOT NULL,
      updated_by TEXT             -- who last changed it
    );

    -- ── Pending Approvals ──────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS pending_approvals (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL ,
      job_id TEXT NOT NULL,
      session_id TEXT,            -- links to negotiation_sessions
      submitted_by TEXT NOT NULL,
      job_summary TEXT NOT NULL,  -- JSON
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      decided_at TEXT,
      rejection_reason TEXT,
      expires_at TEXT NOT NULL
    );

    -- ── Negotiation Sessions ───────────────────────────────────────
    CREATE TABLE IF NOT EXISTS negotiation_sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'created',
      user_agent_id TEXT NOT NULL,
      kernel_id TEXT NOT NULL,
      capability_type TEXT NOT NULL,
      capability_id TEXT,
      network TEXT,
      selections TEXT NOT NULL DEFAULT '{}',     -- JSON
      operator_constraints TEXT NOT NULL,         -- JSON snapshot
      scheduling TEXT,                            -- JSON
      quote TEXT,                                 -- JSON
      contract_terms TEXT,                        -- JSON
      job_id TEXT,
      escrow_address TEXT,
      cwm_id TEXT,
      transitions TEXT NOT NULL DEFAULT '[]',     -- JSON SessionTransition[]
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      committed_at TEXT
    );

    -- ── Policy Rate Counters ───────────────────────────────────────
    CREATE TABLE IF NOT EXISTS policy_rate_counters (
      kernel_id TEXT NOT NULL ,
      window_key TEXT NOT NULL,   -- "hour:2026-03-26T14" or "day:2026-03-26"
      count INTEGER NOT NULL DEFAULT 0,
      total_cost TEXT NOT NULL DEFAULT '0',
      PRIMARY KEY (kernel_id, window_key)
    );

    -- ── Shared Batches (multi-user runs) ───────────────────────────
    CREATE TABLE IF NOT EXISTS shared_batches (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL,
      capability_type TEXT NOT NULL,
      total_slots INTEGER NOT NULL,
      protocol_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      min_slots_to_run INTEGER NOT NULL DEFAULT 1,
      price_per_slot TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USDC',
      evidence_bundle_id TEXT,
      created_at TEXT NOT NULL,
      closes_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS batch_slot_claims (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL REFERENCES shared_batches(id),
      agent_id TEXT NOT NULL,
      slot_indices TEXT NOT NULL,  -- JSON number[]
      sample_labels TEXT NOT NULL, -- JSON string[]
      status TEXT NOT NULL DEFAULT 'claimed',
      amount TEXT NOT NULL,
      escrow_address TEXT,
      claimed_at TEXT NOT NULL
    );

    -- ── OT-2 Chat ────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS ot2_chat_messages (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL,
      role TEXT NOT NULL,            -- "user" | "assistant" | "system"
      content TEXT NOT NULL,
      tool_calls TEXT,               -- JSON array
      status TEXT NOT NULL DEFAULT 'pending',  -- "pending" | "processing" | "completed"
      created_at TEXT NOT NULL
    );

    -- ── OT-2 Camera ─────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS ot2_camera_frames (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL,
      frame_data TEXT NOT NULL,      -- base64 JPEG
      captured_at TEXT NOT NULL
    );

    -- ── Execution Scopes ────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS execution_scopes (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL,
      job_id TEXT,
      created_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      allowed_tools TEXT NOT NULL,          -- JSON string[]
      allowed_pipettes TEXT,               -- JSON string[]
      allowed_slots TEXT,                  -- JSON number[]
      max_commands INTEGER NOT NULL DEFAULT 100,
      command_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    -- ── Tool Call Relay ─────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS tool_call_relay (
      id TEXT PRIMARY KEY,
      scope_id TEXT,
      kernel_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_args TEXT NOT NULL,             -- JSON
      status TEXT NOT NULL DEFAULT 'pending',
      result TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      completed_at TEXT
    );

    -- ── Audit Log ────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor TEXT,
      resource_type TEXT,
      resource_id TEXT,
      action TEXT NOT NULL,
      metadata TEXT,        -- JSON blob
      ip TEXT,
      user_agent TEXT
    );

    CREATE INDEX IF NOT EXISTS audit_log_event_type ON audit_log(event_type);
    CREATE INDEX IF NOT EXISTS audit_log_actor ON audit_log(actor);
    CREATE INDEX IF NOT EXISTS audit_log_resource_type ON audit_log(resource_type);
    CREATE INDEX IF NOT EXISTS audit_log_timestamp ON audit_log(timestamp);

    -- ── A2A Message Persistence ──────────────────────────────────────
    -- Append-only event log for all A2A messages that pass through the bus.
    -- Never updated after insert; prune only via pruneMessagesBefore().
    CREATE TABLE IF NOT EXISTS a2a_messages (
      id TEXT PRIMARY KEY,                      -- A2AMessage.id (nanoid)
      conversation_id TEXT NOT NULL,            -- A2AMessage.conversationId
      from_agent_id TEXT NOT NULL,              -- A2AMessage.from
      to_agent_id TEXT NOT NULL,                -- A2AMessage.to
      in_reply_to TEXT,                         -- A2AMessage.inReplyTo (nullable)
      intent_type TEXT NOT NULL,                -- A2AMessage.intent.type (indexed for filtering)
      intent_payload TEXT NOT NULL,             -- JSON of full A2AMessage.intent
      is_encrypted INTEGER NOT NULL DEFAULT 0,  -- 1 if A2AMessage.encrypted is set
      encrypted_envelope TEXT,                  -- JSON of A2AMessage.encrypted (nullable)
      signature TEXT,                           -- A2AMessage.signature (nullable)
      timestamp TEXT NOT NULL,                  -- A2AMessage.timestamp (ISO-8601)
      persisted_at TEXT NOT NULL                -- Wall-clock time of insert
    );

    CREATE INDEX IF NOT EXISTS a2a_messages_conversation ON a2a_messages(conversation_id);
    CREATE INDEX IF NOT EXISTS a2a_messages_to_agent ON a2a_messages(to_agent_id);
    CREATE INDEX IF NOT EXISTS a2a_messages_from_agent ON a2a_messages(from_agent_id);
    CREATE INDEX IF NOT EXISTS a2a_messages_timestamp ON a2a_messages(timestamp);
    CREATE INDEX IF NOT EXISTS a2a_messages_intent_type ON a2a_messages(intent_type);

    -- Conversation aggregate — upserted on every new message.
    -- Allows O(1) conversation lookup without scanning the message log.
    CREATE TABLE IF NOT EXISTS a2a_conversations (
      id TEXT PRIMARY KEY,                      -- Conversation.id
      participants TEXT NOT NULL,               -- JSON string[] of agent IDs
      status TEXT NOT NULL DEFAULT 'active',    -- "active" | "completed" | "failed" | "expired"
      topic TEXT NOT NULL,                      -- First message's intent.type
      message_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS a2a_conversations_updated ON a2a_conversations(updated_at);
  `);

  // ══════════════════════════════════════════════════════════════════
  // ERP Patterns Foundation — 12 tables across 3 domains
  // (governance, templates, analytics) for Venkiteela-inspired patterns
  // ══════════════════════════════════════════════════════════════════
  sqlite.exec(`
    -- ── Governance ────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS rate_limit_policies (
      id TEXT PRIMARY KEY,
      route_pattern TEXT NOT NULL,
      cost_weight REAL NOT NULL DEFAULT 1,
      free_tier_limit INTEGER NOT NULL DEFAULT 100,
      paid_tier_limit INTEGER NOT NULL DEFAULT 10000,
      enterprise_tier_limit INTEGER NOT NULL DEFAULT 100000,
      window_ms INTEGER NOT NULL DEFAULT 3600000,
      burst_allowance INTEGER NOT NULL DEFAULT 10,
      description TEXT
    );

    CREATE TABLE IF NOT EXISTS dlp_rules (
      id TEXT PRIMARY KEY,
      field_path TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      sensitivity TEXT NOT NULL,
      visible_to_roles TEXT NOT NULL,
      redaction_strategy TEXT NOT NULL,
      mask_pattern TEXT,
      region_precision TEXT
    );

    CREATE TABLE IF NOT EXISTS endpoint_scopes (
      id TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      route_pattern TEXT NOT NULL,
      required_scopes TEXT NOT NULL,
      description TEXT
    );

    -- ── Templates ─────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS capability_template_store (
      id TEXT PRIMARY KEY,
      capability_type TEXT NOT NULL,
      version TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      template_data TEXT NOT NULL,
      author_id TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      tags TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      fork_count INTEGER NOT NULL DEFAULT 0,
      rating REAL,
      rating_count INTEGER NOT NULL DEFAULT 0,
      forked_from TEXT,
      is_verified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS cap_tmpl_type ON capability_template_store(capability_type);
    CREATE INDEX IF NOT EXISTS cap_tmpl_status ON capability_template_store(status);

    CREATE TABLE IF NOT EXISTS machine_profile_store (
      id TEXT PRIMARY KEY,
      capability_type TEXT NOT NULL,
      machine_name TEXT NOT NULL,
      kernel_id TEXT,
      profile_data TEXT NOT NULL,
      author_id TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      tags TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      rating REAL,
      rating_count INTEGER NOT NULL DEFAULT 0,
      is_verified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS machine_profile_type ON machine_profile_store(capability_type);
    CREATE INDEX IF NOT EXISTS machine_profile_kernel ON machine_profile_store(kernel_id);

    CREATE TABLE IF NOT EXISTS verification_templates (
      id TEXT PRIMARY KEY,
      capability_type TEXT NOT NULL,
      version TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      requirements TEXT NOT NULL,
      author_id TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      usage_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS ver_tmpl_type ON verification_templates(capability_type);

    CREATE TABLE IF NOT EXISTS query_templates (
      id TEXT PRIMARY KEY,
      intent TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      version TEXT NOT NULL,
      sql_template TEXT NOT NULL,
      data_sources TEXT NOT NULL,
      params TEXT NOT NULL,
      response_template TEXT NOT NULL,
      example_queries TEXT NOT NULL,
      author_id TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS query_tmpl_intent ON query_templates(intent);

    CREATE TABLE IF NOT EXISTS template_ratings (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL,
      template_type TEXT NOT NULL,
      rater_id TEXT NOT NULL,
      score INTEGER NOT NULL,
      comment TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tmpl_ratings_template ON template_ratings(template_id, template_type);

    -- ── Analytics ─────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS analytics_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      category TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      payload TEXT,
      hash TEXT NOT NULL,
      previous_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS analytics_events_type ON analytics_events(event_type);
    CREATE INDEX IF NOT EXISTS analytics_events_category ON analytics_events(category);
    CREATE INDEX IF NOT EXISTS analytics_events_actor ON analytics_events(actor_id);
    CREATE INDEX IF NOT EXISTS analytics_events_resource ON analytics_events(resource_type, resource_id);
    CREATE INDEX IF NOT EXISTS analytics_events_timestamp ON analytics_events(timestamp);

    CREATE TABLE IF NOT EXISTS materialized_views (
      id TEXT PRIMARY KEY,
      view_type TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      data TEXT NOT NULL,
      computed_at TEXT NOT NULL,
      event_count INTEGER NOT NULL DEFAULT 0,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mat_views_type_scope ON materialized_views(view_type, scope_key);

    CREATE TABLE IF NOT EXISTS compliance_templates (
      id TEXT PRIMARY KEY,
      regulation_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      version TEXT NOT NULL,
      industries TEXT NOT NULL,
      jurisdictions TEXT NOT NULL,
      applicable_capability_types TEXT NOT NULL,
      rules TEXT NOT NULL,
      minimum_assurance_tier INTEGER NOT NULL DEFAULT 0,
      retention_period_days INTEGER NOT NULL DEFAULT 365,
      author_id TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      superseded_by TEXT,
      effective_date TEXT NOT NULL,
      sunset_date TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      rating INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS comp_tmpl_regulation ON compliance_templates(regulation_id);
    CREATE INDEX IF NOT EXISTS comp_tmpl_status ON compliance_templates(status);

    CREATE TABLE IF NOT EXISTS compliance_profiles (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL,
      template_ids TEXT NOT NULL,
      industry TEXT NOT NULL,
      jurisdictions TEXT NOT NULL,
      overrides TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS comp_prof_kernel ON compliance_profiles(kernel_id);

    -- ── Capture Verification Protocol (Wave 4 — gateway-golf) ────────
    -- Mirrors packages/db/src/migrations/0001_capture_verdicts.sql and
    -- 0002_capture_anchors.sql. Kept inline here because the gateway's
    -- runtime migration is a single better-sqlite3 exec(), not drizzle-kit.
    CREATE TABLE IF NOT EXISTS capture_verdicts (
      id              TEXT PRIMARY KEY,
      job_id          TEXT,
      operator_id     TEXT NOT NULL,
      capture_hash    TEXT NOT NULL,
      manifest_hash   TEXT NOT NULL,
      declared_class  INTEGER NOT NULL,
      verified_class  INTEGER NOT NULL,
      verdict         TEXT NOT NULL CHECK (verdict IN ('PASS','PARTIAL','FAIL')),
      gates_passed    TEXT NOT NULL DEFAULT '[]',
      gates_failed    TEXT NOT NULL DEFAULT '[]',
      warnings        TEXT NOT NULL DEFAULT '[]',
      anchor_candidate INTEGER NOT NULL DEFAULT 0,
      result_json     TEXT NOT NULL DEFAULT '{}',
      declared_class_str TEXT NOT NULL,
      verified_class_str TEXT NOT NULL,
      created_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_capture_verdicts_job ON capture_verdicts(job_id);
    CREATE INDEX IF NOT EXISTS idx_capture_verdicts_hash ON capture_verdicts(capture_hash);
    CREATE INDEX IF NOT EXISTS idx_capture_verdicts_operator ON capture_verdicts(operator_id);

    CREATE TABLE IF NOT EXISTS capture_anchors (
      verdict_id   TEXT PRIMARY KEY REFERENCES capture_verdicts(id),
      tx_hash      TEXT NOT NULL UNIQUE,
      block_number INTEGER NOT NULL,
      gas_used     TEXT NOT NULL DEFAULT '0',
      anchored_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_capture_anchors_tx ON capture_anchors(tx_hash);

    -- ── Orchestrator Sessions (Wave 4.3 — persistent state for onboarder) ─
    -- Backs the @pcc/orchestrator-sdk SessionStore interface. Replaces the
    -- in-memory Map so onboarder sessions resume across gateway restarts.
    -- JSON columns round-trip via JSON.stringify/parse on the drizzle side.
    CREATE TABLE IF NOT EXISTS orchestrator_sessions (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      url           TEXT,
      contact_email TEXT,
      state         TEXT NOT NULL,
      capabilities  TEXT,        -- JSON array
      data_sources  TEXT,        -- JSON array
      backend       TEXT,        -- JSON object
      agent         TEXT,        -- JSON object
      extras        TEXT,        -- JSON object
      tenant_id     TEXT,        -- TODO(wave-4.1): scope queries by tenant
      updated_at    INTEGER NOT NULL  -- ms epoch
    );
    CREATE INDEX IF NOT EXISTS idx_orch_sessions_state ON orchestrator_sessions(state);
    CREATE INDEX IF NOT EXISTS idx_orch_sessions_tenant ON orchestrator_sessions(tenant_id);
  `);

  // ══════════════════════════════════════════════════════════════════
  // Contributor Economics — 4 tables for ContributorNFT profiles,
  // sealed RateSchedules, TrainingManifests, and CompositionManifests.
  // Wave 3c persistence; types live in @pcc/spec.
  // ══════════════════════════════════════════════════════════════════
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS contributor_profiles (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      role TEXT NOT NULL,
      schedule_hash TEXT NOT NULL,
      ip_id TEXT,
      contributor_nft_token_id TEXT,
      metadata_uri TEXT,
      registered_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS contributor_profiles_address
      ON contributor_profiles(address);
    CREATE INDEX IF NOT EXISTS contributor_profiles_role
      ON contributor_profiles(role);
    CREATE INDEX IF NOT EXISTS contributor_profiles_schedule_hash
      ON contributor_profiles(schedule_hash);

    CREATE TABLE IF NOT EXISTS rate_schedules (
      schedule_hash TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      segments_json TEXT NOT NULL,
      notes TEXT,
      published_by TEXT NOT NULL,
      published_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rate_schedules_published_by
      ON rate_schedules(published_by);
    CREATE INDEX IF NOT EXISTS rate_schedules_published_at
      ON rate_schedules(published_at);

    CREATE TABLE IF NOT EXISTS training_manifests (
      model_ip_id TEXT PRIMARY KEY,
      base_model_ip_id TEXT,
      dataset_weights_json TEXT NOT NULL,
      methodology_hash TEXT,
      manifest_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS training_manifests_base_model
      ON training_manifests(base_model_ip_id);

    CREATE TABLE IF NOT EXISTS composition_manifests (
      id TEXT PRIMARY KEY,
      capability_ip_id TEXT NOT NULL,
      escrow_address TEXT NOT NULL,
      milestone_index INTEGER NOT NULL,
      manifest_json TEXT NOT NULL,
      manifest_hash TEXT NOT NULL,
      operator_residual_bps INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS composition_manifests_escrow_milestone
      ON composition_manifests(escrow_address, milestone_index);
    CREATE INDEX IF NOT EXISTS composition_manifests_capability
      ON composition_manifests(capability_ip_id);
  `);

  // ── Safe column additions for existing databases ──────────────────
  // SQLite ALTER TABLE ADD COLUMN is idempotent-safe when wrapped in try/catch.
  const safeAddColumn = (table: string, col: string, type: string) => {
    try { sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); } catch { /* already exists */ }
  };
  safeAddColumn("jobs", "parameters", "TEXT");
  safeAddColumn("shop_kernels", "reputation_updated_at", "TEXT");
  // T2.3 — compliance_regulations on machine_registrations (additive for old DBs)
  safeAddColumn("machine_registrations", "compliance_regulations", "TEXT");
  // Wave 4.1.x — tenant_id on jobs (additive; same pattern as machine_registrations)
  safeAddColumn("jobs", "tenant_id", "TEXT");
  // F8 — real assurance tier on jobs (additive). Null = legacy row, read as tier 0.
  safeAddColumn("jobs", "assurance_tier", "INTEGER");
  // Wave 4.1.x — tenant_id on evidence_bundles, capabilities, sensor_aggregates
  safeAddColumn("evidence_bundles", "tenant_id", "TEXT");
  safeAddColumn("evidence_bundles", "session_key_authorization", "TEXT");
  safeAddColumn("capabilities", "tenant_id", "TEXT");
  // Human-node SLA (accept/deadline windows + presence + scheduling mode) on
  // capabilities — additive JSON-as-TEXT column; null for machine capabilities.
  safeAddColumn("capabilities", "sla", "TEXT");
  safeAddColumn("sensor_aggregates", "tenant_id", "TEXT");
  // Evidence Emitter Manifest (supply-side declaration): JSON EmitterDecl[] of
  // the evidence primitives this device can emit. Nullable — legacy/undeclared
  // rows have none. See @pcc/spec emitter-manifest.
  safeAddColumn("kernel_devices", "emits", "TEXT");

  // ── feat/ed25519-keys-and-kernel-ttl (Skylar's audit) ──────────────────
  //
  // Capability + kernel registry hygiene. Every capability and kernel has a
  // soft expiry that the announcer extends via heartbeat. Listings drop
  // expired rows by default so the catalog stops returning ghost capabilities.
  //
  //   last_heartbeat_at — ISO timestamp of the most recent heartbeat.
  //   valid_until       — ISO timestamp after which the row stops appearing
  //                       in default listings (default = now + 24h on insert).
  //
  // Both columns are nullable for backward compat: rows that pre-date this
  // migration default to "always live" (null treated as not-expired) until
  // the next heartbeat or sweep sets the columns. See docs/kernel-lifecycle.md.
  safeAddColumn("capabilities", "last_heartbeat_at", "TEXT");
  safeAddColumn("capabilities", "valid_until", "TEXT");
  safeAddColumn("shop_kernels", "valid_until", "TEXT");

  // signing_address on shop_kernels — the kernel's REAL secp256k1 signing
  // address (checksummed 0x…), proven at registration via EIP-191
  // proof-of-possession over a kernelId-bound message. Same address that
  // signs every machine-log entry, so the oracle can authenticate
  // kernel-signed logs for settlement (evidence primitive #52). Nullable:
  // fail closed — only set when a valid proof is supplied. Additive for old
  // DBs (same pattern as valid_until above).
  safeAddColumn("shop_kernels", "signing_address", "TEXT");

  // Option C — algorithm-tagged signing key on shop_kernels. Additive columns
  // ALONGSIDE signing_address so the registry can prove + serve BOTH families:
  // secp256k1 (EVM address stays in signing_address) and ed25519 (raw 32-byte
  // pubkey "0x"+64hex in signing_key_public_key). signing_key_algorithm is the
  // tag the oracle #52 verifier branches on. Same fail-closed, set-once
  // semantics as signing_address. Additive for old DBs (same pattern as above).
  safeAddColumn("shop_kernels", "signing_key_algorithm", "TEXT");
  safeAddColumn("shop_kernels", "signing_key_public_key", "TEXT");

  // public_key on api_keys — the Ed25519 public key the agent uses to sign
  // evidence + heartbeats + handshakes. Set at provision time (server-
  // generated OR bring-your-own from the request body). Stored as raw
  // 32-byte hex. Nullable so pre-migration keys still resolve. The
  // verification route refuses when null.
  safeAddColumn("api_keys", "public_key", "TEXT");

  // Wave 4.1 — tenant_id on machine_registrations (interim multitenancy).
  // Application-layer filtering, gated by TENANT_ENFORCE env flag.
  safeAddColumn("machine_registrations", "tenant_id", "TEXT");

  // Wave 4.3 — orchestrator_sessions.tenant_id (forward-compat for DBs that
  // pre-date the column; CREATE TABLE above already includes it for fresh DBs)
  safeAddColumn("orchestrator_sessions", "tenant_id", "TEXT");

  // T2.7 — operator ratings.
  // Inline DDL here so the gateway's runtime migration covers it without
  // drizzle-kit. One rating row per (operator, job, buyer); the gateway
  // route enforces buyer-must-own-job upstream.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS operator_ratings (
      id TEXT PRIMARY KEY,
      operator_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      buyer_id TEXT NOT NULL,
      rating INTEGER NOT NULL,
      comment TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_operator_ratings_operator ON operator_ratings(operator_id);
    CREATE INDEX IF NOT EXISTS idx_operator_ratings_job ON operator_ratings(job_id);
    CREATE INDEX IF NOT EXISTS idx_operator_ratings_buyer ON operator_ratings(buyer_id);
  `);

  // ── CID Blob Storage (generic, content-addressable) ─────────────────
  // Distinct from evidence_bundles — this stores ARBITRARY binary artifacts
  // (manufacturing photos, lab raw files, portfolio samples, drone imagery,
  // booking confirmations) keyed by CIDv1. The blob bytes themselves live
  // in the backend (local fs / Helia / Storacha); this table is the index.
  // Soft-delete only (deleted_at). Hard-delete is a separate ops job.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS storage_blobs (
      cid TEXT PRIMARY KEY,
      size_bytes INTEGER NOT NULL,
      media_type TEXT NOT NULL,
      backend TEXT NOT NULL,           -- "local" | "helia" | "storacha"
      uploaded_by TEXT NOT NULL,       -- operator id (email/wallet) of uploader
      uploaded_by_agent_id TEXT,       -- optional agent identifier
      related_offer_id TEXT,           -- optional link to an offer/job for public-read gating
      label TEXT,                      -- caller-supplied human label
      category TEXT,                   -- caller-supplied tag (manufacturing | lab | brokerage | sensory | creative | ...)
      public_read INTEGER NOT NULL DEFAULT 0,  -- 0=auth required, 1=public read allowed
      created_at TEXT NOT NULL,
      deleted_at TEXT                  -- soft-delete tombstone
    );
    CREATE INDEX IF NOT EXISTS idx_storage_blobs_uploaded_by ON storage_blobs(uploaded_by);
    CREATE INDEX IF NOT EXISTS idx_storage_blobs_offer ON storage_blobs(related_offer_id);
    CREATE INDEX IF NOT EXISTS idx_storage_blobs_category ON storage_blobs(category);
    CREATE INDEX IF NOT EXISTS idx_storage_blobs_created ON storage_blobs(created_at);
  `);
  // Forward-compat: in case the table existed without these columns yet,
  // ALTER them in idempotently.
  safeAddColumn("storage_blobs", "uploaded_by_agent_id", "TEXT");
  safeAddColumn("storage_blobs", "related_offer_id", "TEXT");
  safeAddColumn("storage_blobs", "label", "TEXT");
  safeAddColumn("storage_blobs", "category", "TEXT");
  safeAddColumn("storage_blobs", "public_read", "INTEGER DEFAULT 0");
  safeAddColumn("storage_blobs", "deleted_at", "TEXT");

  // Wave 5 — demand-intent capture: capability requests previously lived in
  // an in-memory Map inside the gateway. Persist them and index the
  // compositionSignature so @pcc/demand-intel can fold many envelopes that
  // share the same composition shape efficiently.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS capability_requests (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      requester_email TEXT,
      requester_wallet TEXT,
      budget INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USDC',
      deadline TEXT NOT NULL,
      urgency TEXT NOT NULL,
      status TEXT NOT NULL,
      capability_dag TEXT NOT NULL,
      total_estimated_cost INTEGER NOT NULL DEFAULT 0,
      total_estimated_hours INTEGER NOT NULL DEFAULT 0,
      composition_signature TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS requests_composition_sig_idx ON capability_requests(composition_signature);
    CREATE INDEX IF NOT EXISTS requests_status_idx ON capability_requests(status);
    CREATE INDEX IF NOT EXISTS requests_urgency_idx ON capability_requests(urgency);
    CREATE INDEX IF NOT EXISTS requests_created_at_idx ON capability_requests(created_at);
  `);

  // Universal aggregator (Phase 1) — invocation receipts. One row per
  // proxied indexed-tool invocation, indexed by content-addressed CID for
  // fast lookup and by tool id / caller / dcc class for ranking + auditing.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS invocation_receipts (
      id TEXT PRIMARY KEY,
      receipt_cid TEXT NOT NULL,
      schema_version TEXT NOT NULL DEFAULT '1.0',
      indexed_tool_id TEXT NOT NULL,
      tool_cid TEXT NOT NULL,
      tool_schema_hash_at_call TEXT NOT NULL,
      requested_dcc_class TEXT NOT NULL,
      effective_dcc_class TEXT NOT NULL,
      downgrade_reason TEXT,
      pcc_signature TEXT NOT NULL,
      pcc_key_id TEXT NOT NULL,
      upstream_signature TEXT,
      upstream_key_id TEXT,
      sigstore_bundle_ref TEXT,
      tee_quote TEXT,
      zk_proof TEXT,
      caller_agent_id TEXT NOT NULL,
      caller_session_id TEXT NOT NULL,
      price_paid_usdc TEXT,
      payment_tx_hash TEXT,
      pcc_fee_bps INTEGER NOT NULL DEFAULT 0,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS invocation_receipts_cid_idx ON invocation_receipts(receipt_cid);
    CREATE INDEX IF NOT EXISTS invocation_receipts_tool_idx ON invocation_receipts(indexed_tool_id);
    CREATE INDEX IF NOT EXISTS invocation_receipts_caller_idx ON invocation_receipts(caller_agent_id);
    CREATE INDEX IF NOT EXISTS invocation_receipts_dcc_idx ON invocation_receipts(effective_dcc_class);
    CREATE INDEX IF NOT EXISTS invocation_receipts_created_idx ON invocation_receipts(created_at);
  `);

  // ══════════════════════════════════════════════════════════════════
  // Substrate persistence — the five agentic-substrate routes (compose,
  // asset-outbound, skills, reputation, graph-search) previously held all
  // state in process-local Maps, so every gateway redeploy wiped it. These
  // 14 tables back those routes so compositions, demands, budgets, skills,
  // reputation, and the capability graph survive restarts. Each row keeps the
  // exact domain object in a `data` JSON column for lossless round-trips;
  // flat objects (asset_budgets, agent_reputations) are column-only. Mirrors
  // packages/db/src/schema/substrate.ts and migrations/0003_substrate_persistence.sql.
  // Inline here because the gateway's runtime migration is one better-sqlite3
  // exec(), not drizzle-kit.
  sqlite.exec(`
    -- ── compose ──────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS compositions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      total_price_usd REAL NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      requester_agent_id TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON ComposeResponse
    );
    CREATE INDEX IF NOT EXISTS compositions_status_idx ON compositions(status);
    CREATE INDEX IF NOT EXISTS compositions_expires_idx ON compositions(expires_at);

    CREATE TABLE IF NOT EXISTS composition_candidates (
      capability_id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL,
      operator_address TEXT NOT NULL,
      capability_type TEXT NOT NULL,
      estimated_price_usd REAL NOT NULL,
      estimated_duration_ms INTEGER NOT NULL,
      assurance_tier INTEGER NOT NULL,
      reputation INTEGER,
      available INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON CompositionCandidate
    );
    CREATE INDEX IF NOT EXISTS composition_candidates_type_idx ON composition_candidates(capability_type);

    CREATE TABLE IF NOT EXISTS composition_executions (
      composition_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON ExecuteCompositionResponse
    );

    -- ── reputation ───────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS agent_reputations (
      agent_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      score INTEGER NOT NULL,
      positive_contributions INTEGER NOT NULL DEFAULT 0,
      negative_contributions INTEGER NOT NULL DEFAULT 0,
      disputes_upheld INTEGER NOT NULL DEFAULT 0,
      disputes_rejected INTEGER NOT NULL DEFAULT 0,
      last_updated_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_reputations_kind_idx ON agent_reputations(kind);
    CREATE INDEX IF NOT EXISTS agent_reputations_score_idx ON agent_reputations(score);

    CREATE TABLE IF NOT EXISTS reputation_deltas (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      delta_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      delta REAL NOT NULL,
      reason TEXT NOT NULL,
      composition_id TEXT,
      step_index INTEGER,
      applied_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON ReputationDelta
    );
    CREATE INDEX IF NOT EXISTS reputation_deltas_agent_idx ON reputation_deltas(agent_id);
    CREATE INDEX IF NOT EXISTS reputation_deltas_composition_idx ON reputation_deltas(composition_id);
    CREATE INDEX IF NOT EXISTS reputation_deltas_reason_idx ON reputation_deltas(reason);

    CREATE TABLE IF NOT EXISTS composition_step_outcomes (
      outcome_id TEXT PRIMARY KEY,
      composition_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      agent_id TEXT NOT NULL,
      capability_id TEXT NOT NULL,
      status TEXT NOT NULL,
      final_reputation_applied INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON CompositionStepOutcome
    );
    CREATE UNIQUE INDEX IF NOT EXISTS composition_step_outcomes_step_uq
      ON composition_step_outcomes(composition_id, step_index);

    CREATE TABLE IF NOT EXISTS composition_step_disputes (
      dispute_id TEXT PRIMARY KEY,
      composition_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      disputer_did TEXT NOT NULL,
      status TEXT NOT NULL,
      resolution TEXT,
      resolved_at TEXT,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON CompositionStepDispute
    );
    CREATE INDEX IF NOT EXISTS composition_step_disputes_composition_idx
      ON composition_step_disputes(composition_id);

    -- ── asset-outbound ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS asset_budgets (
      asset_id TEXT PRIMARY KEY,
      owner_did TEXT NOT NULL,
      budget_cap_usd REAL NOT NULL,
      daily_cap_usd REAL NOT NULL,
      spent_today_usd REAL NOT NULL DEFAULT 0,
      spent_lifetime_usd REAL NOT NULL DEFAULT 0,
      allowed_capability_types TEXT,  -- JSON string[] | NULL
      requires_owner_approval INTEGER,  -- 0/1 | NULL
      last_reset_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbound_demands (
      demand_id TEXT PRIMARY KEY,
      asset_id TEXT NOT NULL,
      status TEXT NOT NULL,
      rejection_reason TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON OutboundDemandResponse
    );
    CREATE INDEX IF NOT EXISTS outbound_demands_asset_idx ON outbound_demands(asset_id);
    CREATE INDEX IF NOT EXISTS outbound_demands_status_idx ON outbound_demands(status);

    -- ── skills ───────────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS skill_capabilities (
      id TEXT PRIMARY KEY,
      human_did TEXT NOT NULL,
      skill_type TEXT NOT NULL,
      hourly_rate_usd REAL NOT NULL,
      reputation INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON SkillCapability
    );
    CREATE INDEX IF NOT EXISTS skill_capabilities_type_idx ON skill_capabilities(skill_type);

    CREATE TABLE IF NOT EXISTS skill_jobs (
      job_id TEXT PRIMARY KEY,
      skill_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON SkillJob
    );
    CREATE INDEX IF NOT EXISTS skill_jobs_skill_idx ON skill_jobs(skill_id);

    -- ── graph-search ─────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS graph_search_nodes (
      capability_id TEXT PRIMARY KEY,
      capability_type TEXT NOT NULL,
      kernel_id TEXT NOT NULL,
      estimated_price_usd REAL NOT NULL,
      estimated_duration_ms INTEGER NOT NULL,
      assurance_tier INTEGER NOT NULL,
      reputation INTEGER NOT NULL DEFAULT 0,
      available INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON CapabilityGraphNode
    );
    CREATE INDEX IF NOT EXISTS graph_search_nodes_type_idx ON graph_search_nodes(capability_type);

    CREATE TABLE IF NOT EXISTS graph_search_edges (
      id TEXT PRIMARY KEY,  -- edge key: fromCapabilityId + '->' + toCapabilityId
      from_capability_id TEXT NOT NULL,
      to_capability_id TEXT NOT NULL,
      capability_type_flow TEXT NOT NULL,
      created_at TEXT NOT NULL,
      data TEXT NOT NULL  -- JSON CapabilityGraphEdge
    );
    CREATE INDEX IF NOT EXISTS graph_search_edges_from_idx ON graph_search_edges(from_capability_id);

    CREATE TABLE IF NOT EXISTS graph_search_proposals (
      id TEXT PRIMARY KEY,
      request_json TEXT NOT NULL,
      options_json TEXT NOT NULL,
      search_stats_json TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // ══════════════════════════════════════════════════════════════════
  // On-Ramp UI artifacts — saved/shared/forkable dashboards (artifacts.ts).
  // JSON blob per row (`data`) + indexed scalar columns for the discovery
  // filters (visibility, owner) and slug lookup. Durable SQLite persistence
  // is the whole point — artifacts survive redeploy, unlike runtime-registered
  // CSDs (RAM-only, G5). Mirrors packages/db/src/schema/substrate.ts.
  // ══════════════════════════════════════════════════════════════════
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS ui_artifacts (
      id                TEXT PRIMARY KEY,
      slug              TEXT NOT NULL UNIQUE,
      owner             TEXT NOT NULL,
      visibility        TEXT NOT NULL DEFAULT 'unlisted',
      status            TEXT NOT NULL DEFAULT 'active',
      capability_types  TEXT,                       -- JSON string[] | NULL
      use_count         INTEGER NOT NULL DEFAULT 0,
      load_count        INTEGER NOT NULL DEFAULT 0,
      fork_count        INTEGER NOT NULL DEFAULT 0,
      fork_of           TEXT,
      version           INTEGER NOT NULL DEFAULT 1,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL,
      data              TEXT NOT NULL               -- JSON UiArtifact
    );
    CREATE INDEX IF NOT EXISTS ui_artifacts_owner_idx ON ui_artifacts(owner);
    CREATE INDEX IF NOT EXISTS ui_artifacts_visibility_idx ON ui_artifacts(visibility);
    CREATE INDEX IF NOT EXISTS ui_artifacts_status_idx ON ui_artifacts(status);

    -- Expiring HASHED aliases for ROTATED legacy share slugs (R4 PR4 / D13).
    -- slug_hash = sha256(old-slug); the old weak slug is never stored in plaintext.
    -- An old link resolves via its hash ONLY while now < expires_at (and the target
    -- artifact is still active + public|unlisted). Mirrors substrate.ts legacySlugAliases.
    CREATE TABLE IF NOT EXISTS legacy_slug_aliases (
      slug_hash    TEXT PRIMARY KEY,   -- sha256(old-slug) hex
      artifact_id  TEXT NOT NULL,
      expires_at   TEXT NOT NULL,      -- ISO-8601
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS legacy_slug_aliases_expires_idx ON legacy_slug_aliases(expires_at);
  `);

  // ══════════════════════════════════════════════════════════════════
  // CSD usage attribution — backs the SQLite CsdUsageRepository.
  // Replaces the in-memory Map introduced in PR #118 so per-CSD adoption
  // counters survive gateway restart. Opt-in via PCC_CSD_PERSIST=true; the
  // default in-memory backend keeps suggest-templates tests fast.
  // ══════════════════════════════════════════════════════════════════
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS csd_usage (
      url               TEXT PRIMARY KEY,
      count             INTEGER NOT NULL DEFAULT 0,
      recent_adopters   TEXT NOT NULL DEFAULT '[]',  -- JSON string[]
      last_used_at      TEXT
    );
    CREATE INDEX IF NOT EXISTS csd_usage_count_idx ON csd_usage(count DESC);
  `);

  // ══════════════════════════════════════════════════════════════════
  // Courier-jobs — folded pcc-courier-jobs v0.2 standalone matching layer
  // (https://web-production-3c660.up.railway.app) into the gateway. JSON
  // blob per row (stored in `data`) plus indexed columns for the
  // hot-path filters (status, valid_until). Routes live in
  // routes/courier-jobs.ts; store in services/courier-jobs-store.ts.
  // ══════════════════════════════════════════════════════════════════
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS courier_jobs (
      id           TEXT PRIMARY KEY,
      status       TEXT NOT NULL,
      data         TEXT NOT NULL,  -- JSON CourierJob
      posted_at    TEXT NOT NULL,
      posted_by    TEXT,
      valid_until  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS courier_jobs_status_idx ON courier_jobs(status);
    CREATE INDEX IF NOT EXISTS courier_jobs_valid_until_idx ON courier_jobs(valid_until);
    CREATE INDEX IF NOT EXISTS courier_jobs_posted_at_idx ON courier_jobs(posted_at);

    CREATE TABLE IF NOT EXISTS courier_job_events (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id   TEXT NOT NULL,
      at       TEXT NOT NULL,
      data     TEXT NOT NULL  -- JSON CourierJobEvent
    );
    CREATE INDEX IF NOT EXISTS courier_job_events_job_idx ON courier_job_events(job_id);
  `);

  // ══════════════════════════════════════════════════════════════════
  // Job-offers — generic matching primitive at /api/job-offers/*.
  // Replaces the courier-specific courier_jobs tables with a category-
  // agnostic schema (capability_type first-class, requirements opaque
  // JSON). EVERY PCC adapter (courier, dominos, hamilton, kdense,
  // opentrons, ...) writes here. The courier_jobs tables above remain
  // for backward compat — courier-shim routes also write to job_offers
  // so new posts immediately appear in the generic feed.
  // ══════════════════════════════════════════════════════════════════
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS job_offers (
      id               TEXT PRIMARY KEY,
      capability_type  TEXT NOT NULL,                -- e.g. courier.dispatch, pizza.order, lab.hplc, opentrons.runProtocol
      status           TEXT NOT NULL,
      data             TEXT NOT NULL,                -- JSON JobOffer (full object)
      posted_at        TEXT NOT NULL,
      poster_did       TEXT,                         -- DID of poster (user-agent or kernel)
      valid_until      TEXT NOT NULL,
      idempotency_key  TEXT UNIQUE                   -- caller idempotency
    );
    CREATE INDEX IF NOT EXISTS job_offers_capability_type_idx ON job_offers(capability_type);
    CREATE INDEX IF NOT EXISTS job_offers_status_idx ON job_offers(status);
    CREATE INDEX IF NOT EXISTS job_offers_valid_until_idx ON job_offers(valid_until);
    CREATE INDEX IF NOT EXISTS job_offers_posted_at_idx ON job_offers(posted_at);
    CREATE INDEX IF NOT EXISTS job_offers_poster_did_idx ON job_offers(poster_did);

    CREATE TABLE IF NOT EXISTS job_offer_events (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id  TEXT NOT NULL,
      at        TEXT NOT NULL,
      data      TEXT NOT NULL                        -- JSON JobOfferEvent
    );
    CREATE INDEX IF NOT EXISTS job_offer_events_offer_idx ON job_offer_events(offer_id);
  `);

  // ══════════════════════════════════════════════════════════════════
  // Carrier shipments (print-and-mail physical-provenance oracle input).
  // ADDITIVE, new tables only. Written by gateway/services/carrier-shipment-
  // store.ts with the same write-through pattern as job_offers above. A
  // pre-execution ShipmentCommitment that only lived in memory would vanish
  // on restart and make the carrier's genuine scan webhook unmatched (and
  // allow a second charged label for the same job) — sol #297 finding 8.
  // tracking_code is UNIQUE so a duplicate/empty code can never be indexed
  // to two jobs (finding 6/13); webhook event ids are the replay ledger.
  // ══════════════════════════════════════════════════════════════════
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS carrier_shipments (
      job_id         TEXT PRIMARY KEY,             -- the cross-process spending lock: reserved BEFORE /buy
      tracking_code  TEXT UNIQUE,                  -- NULL until EasyPost has charged; then immutable
      carrier        TEXT,
      status         TEXT NOT NULL,                -- reserved | buy_in_flight | purchased_pending | reconciliation_required | label_bought | in_transit | delivered | return_to_sender | failed
      version        INTEGER NOT NULL DEFAULT 0,   -- CAS token: every UPDATE asserts + bumps it (sol #297 R3-2)
      data           TEXT NOT NULL,                -- JSON CarrierShipmentRecord (full object)
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS carrier_shipments_status_idx ON carrier_shipments(status);

    CREATE TABLE IF NOT EXISTS carrier_webhook_events (
      event_id   TEXT PRIMARY KEY,                 -- provider (EasyPost) event id: the replay/dedupe key
      job_id     TEXT NOT NULL,
      at         TEXT NOT NULL,
      data       TEXT NOT NULL                     -- JSON: raw signed webhook body (b64) + signature header + parsed status
    );
    CREATE INDEX IF NOT EXISTS carrier_webhook_events_job_idx ON carrier_webhook_events(job_id);

    -- Signature-valid tracker events that could not be matched/applied when
    -- they arrived (scan before purchase recorded / before finalize, or a
    -- stale process). Ledgered durably so correctness never depends on the
    -- provider retrying long enough (sol #297 R3-5); replayed after
    -- markPurchased/finalize against the same dedupe key as applied events.
    CREATE TABLE IF NOT EXISTS carrier_unmatched_events (
      event_id      TEXT PRIMARY KEY,              -- provider event id (same id-space as carrier_webhook_events)
      tracking_code TEXT NOT NULL,
      at            TEXT NOT NULL,
      data          TEXT NOT NULL                  -- JSON: raw signed webhook body (b64) + signature header + parsed event
    );
    CREATE INDEX IF NOT EXISTS carrier_unmatched_events_code_idx ON carrier_unmatched_events(tracking_code);
  `);

  // W1 wallet link requests and public-key consent receipts.
  // Mirrors migrations/0004_wallet_links.sql.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS wallet_link_requests (
      id TEXT PRIMARY KEY,
      key_type TEXT NOT NULL CHECK (key_type IN ('secp256k1', 'ed25519')),
      address_or_pubkey TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('agent', 'device')),
      label TEXT NOT NULL,
      client_info TEXT,
      kernel_id TEXT,
      chain_id INTEGER NOT NULL,
      env TEXT NOT NULL,
      domain TEXT NOT NULL,
      nonce TEXT NOT NULL UNIQUE,
      user_code TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending_proof', 'awaiting_approval', 'approved', 'denied', 'failed', 'expired')),
      message TEXT NOT NULL,
      consent_version TEXT NOT NULL,
      consent_sha256 TEXT NOT NULL,
      proof_signature TEXT,
      proof_consumed_at TEXT,
      account_id TEXT,
      created_by_key_id TEXT,
      approved_by TEXT,
      approved_by_key_id TEXT,
      decided_at TEXT,
      link_id TEXT,
      requester_ip_class TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS wallet_link_requests_pending_code_uq
      ON wallet_link_requests(user_code)
      WHERE status IN ('pending_proof', 'awaiting_approval');
    CREATE INDEX IF NOT EXISTS wallet_link_requests_pending_key_idx
      ON wallet_link_requests(key_type, lower(address_or_pubkey), chain_id, status, expires_at);
    CREATE INDEX IF NOT EXISTS wallet_link_requests_expires_idx
      ON wallet_link_requests(expires_at);

    CREATE TABLE IF NOT EXISTS wallet_links (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      account_proof TEXT NOT NULL CHECK (account_proof IN ('siwe', 'claimed')),
      role TEXT NOT NULL CHECK (role IN ('agent', 'device')),
      subject_type TEXT NOT NULL,
      subject_id TEXT,
      key_type TEXT NOT NULL CHECK (key_type IN ('secp256k1', 'ed25519')),
      address_or_pubkey TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      label TEXT NOT NULL,
      consent_version TEXT NOT NULL,
      consent_sha256 TEXT NOT NULL,
      proof_message TEXT NOT NULL,
      proof_signature TEXT NOT NULL,
      approval_signature TEXT,
      request_id TEXT NOT NULL,
      created_by_key_id TEXT,
      approved_by TEXT NOT NULL,
      approved_by_key_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      revoked_by TEXT,
      revoke_reason TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS wallet_links_active_key_uq
      ON wallet_links(key_type, lower(address_or_pubkey), chain_id)
      WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS wallet_links_account_idx ON wallet_links(account_id);
    CREATE INDEX IF NOT EXISTS wallet_links_account_lower_idx ON wallet_links (lower(account_id));
  `);

  // W2 per-link testnet faucet claims.
  // Mirrors migrations/0005_faucet_claims.sql.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS faucet_claims (
      link_id TEXT NOT NULL,
      token TEXT NOT NULL,
      seq INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      account_proof TEXT NOT NULL CHECK (account_proof IN ('siwe', 'claimed')),
      approved_by_key_id TEXT,
      address TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      amount TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
      tx_hash TEXT,
      error_class TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_until TEXT,
      last_attempt_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (link_id, token, seq),
      CHECK ((token = 'eth' AND amount = '0.0001') OR (token = 'usdc' AND amount = '1')),
      CHECK ((status = 'succeeded') = (tx_hash IS NOT NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS faucet_claims_tx_hash_uq
      ON faucet_claims(tx_hash) WHERE tx_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS faucet_claims_address_created_idx
      ON faucet_claims(address, created_at);
    CREATE INDEX IF NOT EXISTS faucet_claims_account_created_idx
      ON faucet_claims(account_id, created_at);
    CREATE INDEX IF NOT EXISTS faucet_claims_created_idx
      ON faucet_claims(created_at);
  `);

  // ── ALTER TABLE migrations (ERC-8004 onchain tracking) ──────────
  // Use the in-scope 3-arg safeAddColumn (closure captures sqlite).
  // SQLite has no ALTER COLUMN; new columns are appended idempotently.
  safeAddColumn("api_keys", "onchain_agent_id", "TEXT");
  safeAddColumn("api_keys", "onchain_status", "TEXT DEFAULT 'pending'");
  safeAddColumn("api_keys", "onchain_tx_hash", "TEXT");
  safeAddColumn("api_keys", "onchain_registry_address", "TEXT");
  safeAddColumn("api_keys", "onchain_chain_id", "INTEGER");
  safeAddColumn("api_keys", "onchain_attempted_at", "TEXT");
  safeAddColumn("api_keys", "onchain_error", "TEXT");
  // Wallet metadata columns remain compatible with existing table definitions.
  safeAddColumn("api_keys", "operator_wallet_address", "TEXT");
  safeAddColumn("api_keys", "operator_wallet_private_key", "TEXT");
  safeAddColumn("api_keys", "operator_wallet_custody", "TEXT DEFAULT 'gateway'");
  safeAddColumn("api_keys", "agent_wallet_onchain_status", "TEXT DEFAULT 'pending'");
  safeAddColumn("api_keys", "agent_wallet_onchain_tx_hash", "TEXT");
  safeAddColumn("api_keys", "agent_wallet_onchain_error", "TEXT");
  // V3 Mode-B dispatch: version column on escrows.
  safeAddColumn("escrows", "version", "TEXT DEFAULT 'v2'");
  // N4b-gw r7 F3: the relay's execution lease (claim token, then start).
  safeAddColumn("tool_call_relay", "claim_token_hash", "TEXT");
  safeAddColumn("tool_call_relay", "started_at", "TEXT");
  // Option B (ERC-4337 smart wallet + passkey) groundwork.
  safeAddColumn("api_keys", "smart_wallet_address", "TEXT");
  safeAddColumn("api_keys", "passkey_credential_id", "TEXT");
  safeAddColumn("api_keys", "passkey_public_key", "TEXT");
  safeAddColumn("api_keys", "passkey_rp_id", "TEXT");
  // Option B Phase A: durable challenge-cache table (replaces in-memory Map).
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS passkey_sessions (
      session_id TEXT PRIMARY KEY,
      challenge TEXT NOT NULL,
      rp_id TEXT NOT NULL,
      expected_origin TEXT NOT NULL,
      operator_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS passkey_sessions_expires_at ON passkey_sessions(expires_at);
  `);

  // Settlement package receipt and one-use gateway challenge ledger.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS gateway_receipts (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      kernel_id TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      escrow TEXT NOT NULL,
      settlement_unit_id TEXT NOT NULL,
      package_digest TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      receipt_digest TEXT NOT NULL,
      signature_hex TEXT NOT NULL,
      kid TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS gateway_receipts_job_idx
      ON gateway_receipts(job_id);
    CREATE UNIQUE INDEX IF NOT EXISTS gateway_receipts_unit_idx
      ON gateway_receipts(chain_id, escrow, settlement_unit_id);

    CREATE TABLE IF NOT EXISTS settlement_challenges (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      escrow TEXT NOT NULL,
      settlement_unit_id TEXT NOT NULL,
      nonce TEXT NOT NULL,
      t_challenge_ref TEXT NOT NULL,
      state TEXT NOT NULL CONSTRAINT settlement_challenges_state_check CHECK (state IN ('issued', 'consumed')),
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS settlement_challenges_open_unit_idx
      ON settlement_challenges(chain_id, escrow, settlement_unit_id) WHERE state = 'issued';
  `);
  // N145 Q9: append-only buyer funding records and immutable prepare rows.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS escrow_funding (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 200),
      chain_id INTEGER NOT NULL CHECK (typeof(chain_id) = 'integer' AND chain_id > 0),
      escrow TEXT NOT NULL CHECK (escrow = lower(escrow) AND length(escrow) = 42 AND substr(escrow,1,2) = '0x' AND substr(escrow,3) NOT GLOB '*[^0-9a-f]*' AND escrow <> '0x0000000000000000000000000000000000000000'),
      buyer TEXT NOT NULL CHECK (buyer = lower(buyer) AND length(buyer) = 42 AND substr(buyer,1,2) = '0x' AND substr(buyer,3) NOT GLOB '*[^0-9a-f]*' AND buyer <> '0x0000000000000000000000000000000000000000'),
      operator TEXT NOT NULL CHECK (operator = lower(operator) AND length(operator) = 42 AND substr(operator,1,2) = '0x' AND substr(operator,3) NOT GLOB '*[^0-9a-f]*' AND operator <> '0x0000000000000000000000000000000000000000'),
      finality TEXT NOT NULL CHECK (finality IN ('latest', 'finalized')),
      block_number TEXT NOT NULL CHECK (block_number NOT GLOB '*[^0-9]*' AND length(block_number) BETWEEN 1 AND 20 AND (block_number = '0' OR substr(block_number,1,1) <> '0')),
      block_hash TEXT NOT NULL CHECK (block_hash = lower(block_hash) AND length(block_hash) = 66 AND substr(block_hash,1,2) = '0x' AND substr(block_hash,3) NOT GLOB '*[^0-9a-f]*'),
      funding_block_number TEXT NOT NULL CHECK (funding_block_number NOT GLOB '*[^0-9]*' AND length(funding_block_number) BETWEEN 1 AND 20 AND (funding_block_number = '0' OR substr(funding_block_number,1,1) <> '0')),
      funding_block_hash TEXT NOT NULL CHECK (funding_block_hash = lower(funding_block_hash) AND length(funding_block_hash) = 66 AND substr(funding_block_hash,1,2) = '0x' AND substr(funding_block_hash,3) NOT GLOB '*[^0-9a-f]*'),
      funded_at INTEGER NOT NULL CHECK (typeof(funded_at) = 'integer' AND funded_at > 0),
      verifier_version TEXT NOT NULL CHECK (length(verifier_version) BETWEEN 1 AND 100),
      verified_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS escrow_funding_final_scope_uq ON escrow_funding(scope_id) WHERE finality = 'finalized';
    CREATE UNIQUE INDEX IF NOT EXISTS escrow_funding_final_escrow_uq ON escrow_funding(chain_id, escrow) WHERE finality = 'finalized';
    CREATE TRIGGER IF NOT EXISTS escrow_funding_no_update BEFORE UPDATE ON escrow_funding
      BEGIN SELECT RAISE(ABORT, 'escrow_funding is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS escrow_funding_no_delete BEFORE DELETE ON escrow_funding
      BEGIN SELECT RAISE(ABORT, 'escrow_funding is append-only'); END;

    CREATE TRIGGER IF NOT EXISTS escrow_funding_no_replace BEFORE INSERT ON escrow_funding
      WHEN EXISTS (SELECT 1 FROM escrow_funding WHERE id = NEW.id)
        OR (NEW.finality = 'finalized' AND EXISTS (
          SELECT 1 FROM escrow_funding WHERE finality = 'finalized'
            AND (scope_id = NEW.scope_id OR (chain_id = NEW.chain_id AND escrow = NEW.escrow))
        ))
      BEGIN SELECT RAISE(ABORT, 'escrow_funding_no_replace'); END;

    CREATE TABLE IF NOT EXISTS funding_prepares (
      id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
      scope_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      job_id_hash TEXT NOT NULL CHECK (job_id_hash = lower(job_id_hash) AND length(job_id_hash) = 66 AND substr(job_id_hash,1,2) = '0x' AND substr(job_id_hash,3) NOT GLOB '*[^0-9a-f]*'),
      chain_id INTEGER NOT NULL CHECK (typeof(chain_id) = 'integer' AND chain_id > 0),
      escrow TEXT NOT NULL CHECK (escrow = lower(escrow) AND length(escrow) = 42 AND substr(escrow,1,2) = '0x' AND substr(escrow,3) NOT GLOB '*[^0-9a-f]*' AND escrow <> '0x0000000000000000000000000000000000000000'),
      s01_record_sha256 TEXT NOT NULL CHECK (s01_record_sha256 = lower(s01_record_sha256) AND length(s01_record_sha256) = 64 AND s01_record_sha256 NOT GLOB '*[^0-9a-f]*'),
      s01_schedule_id TEXT NOT NULL,
      s01_schedule_testnet_only INTEGER NOT NULL CHECK (typeof(s01_schedule_testnet_only) = 'integer' AND s01_schedule_testnet_only IN (0, 1)),
      factory TEXT NOT NULL CHECK (factory = lower(factory) AND length(factory) = 42 AND substr(factory,1,2) = '0x' AND substr(factory,3) NOT GLOB '*[^0-9a-f]*' AND factory <> '0x0000000000000000000000000000000000000000'),
      implementation TEXT NOT NULL CHECK (implementation = lower(implementation) AND length(implementation) = 42 AND substr(implementation,1,2) = '0x' AND substr(implementation,3) NOT GLOB '*[^0-9a-f]*' AND implementation <> '0x0000000000000000000000000000000000000000'),
      usdc TEXT NOT NULL CHECK (usdc = lower(usdc) AND length(usdc) = 42 AND substr(usdc,1,2) = '0x' AND substr(usdc,3) NOT GLOB '*[^0-9a-f]*' AND usdc <> '0x0000000000000000000000000000000000000000'),
      payer TEXT NOT NULL CHECK (payer = lower(payer) AND length(payer) = 42 AND substr(payer,1,2) = '0x' AND substr(payer,3) NOT GLOB '*[^0-9a-f]*' AND payer <> '0x0000000000000000000000000000000000000000'),
      operator TEXT NOT NULL CHECK (operator = lower(operator) AND length(operator) = 42 AND substr(operator,1,2) = '0x' AND substr(operator,3) NOT GLOB '*[^0-9a-f]*' AND operator <> '0x0000000000000000000000000000000000000000'),
      terms_hash TEXT NOT NULL CHECK (terms_hash = lower(terms_hash) AND length(terms_hash) = 66 AND substr(terms_hash,1,2) = '0x' AND substr(terms_hash,3) NOT GLOB '*[^0-9a-f]*'),
      policy_nonce TEXT NOT NULL CHECK (policy_nonce NOT GLOB '*[^0-9]*' AND length(policy_nonce) BETWEEN 1 AND 78 AND (policy_nonce = '0' OR substr(policy_nonce,1,1) <> '0')),
      pre_policy_root TEXT NOT NULL CHECK (pre_policy_root = lower(pre_policy_root) AND length(pre_policy_root) = 66 AND substr(pre_policy_root,1,2) = '0x' AND substr(pre_policy_root,3) NOT GLOB '*[^0-9a-f]*'),
      accepted_policy_digest TEXT NOT NULL CHECK (accepted_policy_digest = lower(accepted_policy_digest) AND length(accepted_policy_digest) = 66 AND substr(accepted_policy_digest,1,2) = '0x' AND substr(accepted_policy_digest,3) NOT GLOB '*[^0-9a-f]*'),
      total_gross TEXT NOT NULL CHECK (total_gross NOT GLOB '*[^0-9]*' AND length(total_gross) BETWEEN 1 AND 78 AND (total_gross = '0' OR substr(total_gross,1,1) <> '0')),
      quote_snapshot TEXT NOT NULL,
      configs TEXT NOT NULL,
      unit_ids TEXT NOT NULL,
      expiry INTEGER NOT NULL CHECK (typeof(expiry) = 'integer'),
      scope_expires_at TEXT NOT NULL,
      finality_f_s INTEGER NOT NULL CHECK (typeof(finality_f_s) = 'integer' AND finality_f_s >= 0),
      margin_m_s INTEGER NOT NULL CHECK (typeof(margin_m_s) = 'integer' AND margin_m_s >= 0),
      reclaim_at_earliest INTEGER NOT NULL CHECK (typeof(reclaim_at_earliest) = 'integer'),
      reclaim_at_latest INTEGER NOT NULL CHECK (typeof(reclaim_at_latest) = 'integer'),
      reconcile_until INTEGER NOT NULL CHECK (typeof(reconcile_until) = 'integer'),
      typed_data_digest TEXT NOT NULL CHECK (typed_data_digest = lower(typed_data_digest) AND length(typed_data_digest) = 66 AND substr(typed_data_digest,1,2) = '0x' AND substr(typed_data_digest,3) NOT GLOB '*[^0-9a-f]*'),
      operator_signature TEXT CHECK (operator_signature IS NULL OR (operator_signature = lower(operator_signature) AND substr(operator_signature,1,2) = '0x' AND length(operator_signature) >= 4 AND length(operator_signature) % 2 = 0 AND substr(operator_signature,3) NOT GLOB '*[^0-9a-f]*')),
      signature_verified_at TEXT,
      signed_at TEXT,
      served_payload BLOB,
      served_payload_sha256 TEXT CHECK (served_payload_sha256 IS NULL OR (served_payload_sha256 = lower(served_payload_sha256) AND length(served_payload_sha256) = 64 AND served_payload_sha256 NOT GLOB '*[^0-9a-f]*')),
      state TEXT NOT NULL CHECK (state IN ('pending_signature', 'served', 'superseded', 'expired')),
      created_at TEXT NOT NULL,
      signature_requested_at TEXT,
      ended_at TEXT,
      superseded_by TEXT,
      CHECK (reclaim_at_earliest <= reclaim_at_latest),
      CHECK (expiry < reclaim_at_earliest),
      CHECK (reconcile_until + finality_f_s <= reclaim_at_earliest),
      CHECK (s01_schedule_testnet_only = 1 OR reconcile_until <= reclaim_at_earliest - 777600),
      CHECK (json_valid(quote_snapshot) AND json_valid(configs) AND json_valid(unit_ids) AND json_type(unit_ids) = 'array'),
      CHECK (served_payload IS NULL OR (typeof(served_payload) = 'blob' AND length(served_payload) > 0)),
      CHECK (state <> 'served' OR (operator_signature IS NOT NULL AND signature_verified_at IS NOT NULL AND signed_at IS NOT NULL AND served_payload IS NOT NULL AND served_payload_sha256 IS NOT NULL)),
      CHECK (state NOT IN ('superseded', 'expired') OR ended_at IS NOT NULL),
      CHECK ((state = 'superseded') = (superseded_by IS NOT NULL))
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS funding_prepares_escrow_uq ON funding_prepares(chain_id, escrow);
    CREATE UNIQUE INDEX IF NOT EXISTS funding_prepares_live_scope_uq ON funding_prepares(scope_id) WHERE state IN ('pending_signature', 'served');
    CREATE INDEX IF NOT EXISTS funding_prepares_job_idx ON funding_prepares(job_id);
    CREATE TRIGGER IF NOT EXISTS funding_prepares_no_replace BEFORE INSERT ON funding_prepares
      WHEN EXISTS (SELECT 1 FROM funding_prepares WHERE id = NEW.id)
        OR EXISTS (SELECT 1 FROM funding_prepares WHERE chain_id = NEW.chain_id AND escrow = NEW.escrow)
        OR (NEW.state IN ('pending_signature', 'served') AND EXISTS (
          SELECT 1 FROM funding_prepares WHERE scope_id = NEW.scope_id AND state IN ('pending_signature', 'served')
        ))
      BEGIN SELECT RAISE(ABORT, 'funding_prepares_no_replace'); END;
    CREATE TRIGGER IF NOT EXISTS funding_prepares_frozen
      BEFORE UPDATE OF id, scope_id, job_id, job_id_hash, chain_id, escrow, s01_record_sha256, s01_schedule_id, s01_schedule_testnet_only, factory, implementation, usdc, payer, operator, terms_hash, policy_nonce, pre_policy_root, accepted_policy_digest, total_gross, quote_snapshot, configs, unit_ids, expiry, scope_expires_at, finality_f_s, margin_m_s, reclaim_at_earliest, reclaim_at_latest, reconcile_until, typed_data_digest, created_at ON funding_prepares
      BEGIN SELECT RAISE(ABORT, 'funding_prepares_frozen'); END;
    CREATE TRIGGER IF NOT EXISTS funding_prepares_signed_once
      BEFORE UPDATE OF operator_signature, signature_verified_at, signed_at, served_payload, served_payload_sha256 ON funding_prepares
      WHEN NOT (OLD.state = 'pending_signature' AND NEW.state = 'served')
      BEGIN SELECT RAISE(ABORT, 'funding_prepares_signed_once'); END;
    CREATE TRIGGER IF NOT EXISTS funding_prepares_transitions
      BEFORE UPDATE OF state ON funding_prepares
      WHEN NOT ((OLD.state = 'pending_signature' AND NEW.state IN ('served', 'superseded', 'expired')) OR (OLD.state = 'served' AND NEW.state IN ('superseded', 'expired')))
      BEGIN SELECT RAISE(ABORT, 'funding_prepares_transitions'); END;
    CREATE TRIGGER IF NOT EXISTS funding_prepares_end_once
      BEFORE UPDATE OF ended_at, superseded_by ON funding_prepares
      WHEN NOT (OLD.state IN ('pending_signature', 'served') AND NEW.state IN ('superseded', 'expired'))
      BEGIN SELECT RAISE(ABORT, 'funding_prepares_end_once'); END;
    CREATE TRIGGER IF NOT EXISTS funding_prepares_requested
      BEFORE UPDATE OF signature_requested_at ON funding_prepares
      WHEN OLD.state <> 'pending_signature'
      BEGIN SELECT RAISE(ABORT, 'funding_prepares_requested'); END;
    CREATE TRIGGER IF NOT EXISTS funding_prepares_no_delete BEFORE DELETE ON funding_prepares
      BEGIN SELECT RAISE(ABORT, 'funding_prepares_no_delete'); END;
  `);
  // N21: kernel payout bindings (report-only). Mirrors migrations/0008_kernel_payout_bindings.sql.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS kernel_payout_bindings (
      id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
      kernel_id TEXT NOT NULL CHECK (length(kernel_id) BETWEEN 1 AND 200),
      chain_id INTEGER NOT NULL CHECK (typeof(chain_id) = 'integer' AND chain_id > 0),
      payout_address TEXT NOT NULL CHECK (payout_address = lower(payout_address) AND length(payout_address) = 42 AND substr(payout_address,1,2) = '0x' AND substr(payout_address,3) NOT GLOB '*[^0-9a-f]*' AND payout_address <> '0x0000000000000000000000000000000000000000'),
      bound_by_wallet TEXT NOT NULL CHECK (bound_by_wallet = lower(bound_by_wallet) AND length(bound_by_wallet) = 42 AND substr(bound_by_wallet,1,2) = '0x' AND substr(bound_by_wallet,3) NOT GLOB '*[^0-9a-f]*' AND bound_by_wallet <> '0x0000000000000000000000000000000000000000'),
      proof_via TEXT NOT NULL CHECK (proof_via = 'siwe-session'),
      proof_carrier TEXT NOT NULL CHECK (proof_carrier IN ('key', 'bearer-session')),
      consent_version TEXT NOT NULL CHECK (length(consent_version) BETWEEN 1 AND 100),
      consent_sha256 TEXT NOT NULL CHECK (consent_sha256 = lower(consent_sha256) AND length(consent_sha256) = 64 AND consent_sha256 NOT GLOB '*[^0-9a-f]*'),
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      revoked_by TEXT CHECK (revoked_by IN ('owner', 'admin')),
      revoke_reason TEXT CHECK (revoke_reason IN ('owner_revoked', 'admin_revoked', 'rebound')),
      CHECK ((revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL)
          OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revoke_reason IS NOT NULL)),
      CHECK (revoke_reason IS NULL
          OR (revoked_by = 'admin' AND revoke_reason = 'admin_revoked')
          OR (revoked_by = 'owner' AND revoke_reason IN ('owner_revoked', 'rebound'))),
      CHECK (payout_address = bound_by_wallet)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS kernel_payout_bindings_active_uq
      ON kernel_payout_bindings(kernel_id, chain_id) WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS kernel_payout_bindings_kernel_idx ON kernel_payout_bindings(kernel_id, chain_id, created_at);
    CREATE TRIGGER IF NOT EXISTS kernel_payout_bindings_no_delete BEFORE DELETE ON kernel_payout_bindings
      BEGIN SELECT RAISE(ABORT, 'kernel_payout_bindings keeps its history'); END;
    CREATE TRIGGER IF NOT EXISTS kernel_payout_bindings_revoke_only BEFORE UPDATE ON kernel_payout_bindings
      WHEN OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
        OR NEW.id IS NOT OLD.id OR NEW.kernel_id IS NOT OLD.kernel_id OR NEW.chain_id IS NOT OLD.chain_id
        OR NEW.payout_address IS NOT OLD.payout_address OR NEW.bound_by_wallet IS NOT OLD.bound_by_wallet
        OR NEW.proof_via IS NOT OLD.proof_via OR NEW.proof_carrier IS NOT OLD.proof_carrier
        OR NEW.consent_version IS NOT OLD.consent_version OR NEW.consent_sha256 IS NOT OLD.consent_sha256
        OR NEW.created_at IS NOT OLD.created_at
      BEGIN SELECT RAISE(ABORT, 'kernel_payout_bindings_revoke_only'); END;
    CREATE TRIGGER IF NOT EXISTS kernel_payout_bindings_born_active BEFORE INSERT ON kernel_payout_bindings
      WHEN NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL OR NEW.revoke_reason IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'kernel_payout_bindings_born_active'); END;
    CREATE TRIGGER IF NOT EXISTS kernel_payout_bindings_no_replace BEFORE INSERT ON kernel_payout_bindings
      WHEN EXISTS (SELECT 1 FROM kernel_payout_bindings WHERE id = NEW.id)
        OR (NEW.revoked_at IS NULL AND EXISTS (
          SELECT 1 FROM kernel_payout_bindings
          WHERE kernel_id = NEW.kernel_id AND chain_id = NEW.chain_id AND revoked_at IS NULL))
      BEGIN SELECT RAISE(ABORT, 'kernel_payout_bindings_no_replace'); END;
  `);

  // Registration challenges preserve the exact message and issuing key identity.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS kernel_registration_challenges (
      id TEXT PRIMARY KEY,
      kernel_id TEXT NOT NULL,
      algorithm TEXT NOT NULL CHECK (algorithm IN ('ed25519', 'secp256k1')),
      signer TEXT NOT NULL,
      created_by_key_id TEXT,
      nonce TEXT NOT NULL,
      env TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      domain TEXT NOT NULL,
      message TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE TRIGGER IF NOT EXISTS kernel_registration_challenges_creator_immutable
      BEFORE UPDATE OF created_by_key_id ON kernel_registration_challenges
      WHEN NEW.created_by_key_id IS NOT OLD.created_by_key_id
      BEGIN
        SELECT RAISE(ABORT, 'Registration challenge creator is immutable');
      END;
  `);
  // Session-issued challenges must retain the issuing identity on upgrades too.
  safeAddColumn("kernel_registration_challenges", "created_by_session_identity", "TEXT");
  sqlite.exec(`
    CREATE TRIGGER IF NOT EXISTS kernel_registration_challenges_session_creator_immutable
      BEFORE UPDATE OF created_by_session_identity ON kernel_registration_challenges
      WHEN NEW.created_by_session_identity IS NOT OLD.created_by_session_identity
      BEGIN
        SELECT RAISE(ABORT, 'Registration challenge creator is immutable');
      END;
    CREATE INDEX IF NOT EXISTS kernel_registration_challenges_expires_at_idx
      ON kernel_registration_challenges(expires_at);
  `);
  safeAddColumn("machine_registrations", "created_by_key_id", "TEXT");
  sqlite.exec(`
    CREATE TRIGGER IF NOT EXISTS machine_registrations_creator_key_set_once
      BEFORE UPDATE OF created_by_key_id ON machine_registrations
      WHEN NEW.created_by_key_id IS NOT OLD.created_by_key_id
      BEGIN
        SELECT RAISE(ABORT, 'machine_registrations_creator_key_set_once');
      END;
    CREATE TRIGGER IF NOT EXISTS machine_registrations_creator_key_no_replace
      BEFORE INSERT ON machine_registrations
      WHEN EXISTS (
        SELECT 1 FROM machine_registrations
        WHERE id = NEW.id AND created_by_key_id IS NOT NEW.created_by_key_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'machine_registrations_creator_key_set_once');
      END;
  `);
  upgradeSeededGovernanceRows(sqlite);
  scrubOperatorWalletPrivateKeys(sqlite);
}

/**
 * NULL the legacy key column and zero the bytes this UPDATE frees. Whenever
 * keys were NULLed, or an unfinished compaction is found, VACUUM rebuilds the
 * live DB file so earlier copies cannot survive in live or free pages. A
 * checked TRUNCATE checkpoint then empties the WAL.
 *
 * This cannot erase pre-existing backups/volume snapshots or filesystem
 * blocks belonging to deleted or truncated files. VACUUM holds the boot-time
 * write lock and needs roughly the DB's size in free volume space for the WAL,
 * plus temporary space for the rebuild.
 */
export function scrubOperatorWalletPrivateKeys(sqlite: Database.Database): void {
  const columns = sqlite.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "operator_wallet_private_key")) return;

  const previousSecureDelete = sqlite.pragma("secure_delete", { simple: true }) as number;
  let changes: number;
  try {
    sqlite.pragma("secure_delete = ON");
    changes = sqlite.transaction(() => {
      const updated = sqlite.prepare(
        "UPDATE api_keys SET operator_wallet_private_key = NULL WHERE operator_wallet_private_key IS NOT NULL",
      ).run().changes;
      // The flag commits with the UPDATE: a failed/interrupted rebuild must
      // still be retried on a boot that finds no remaining non-NULL keys.
      if (updated > 0) {
        sqlite.exec("CREATE TABLE IF NOT EXISTS operator_wallet_key_vacuum_pending (pending INTEGER)");
      }
      return updated;
    }).immediate();
  } finally {
    sqlite.pragma(`secure_delete = ${previousSecureDelete === 2 ? "FAST" : previousSecureDelete}`);
  }

  const remaining = sqlite.prepare(
    "SELECT COUNT(*) AS count FROM api_keys WHERE operator_wallet_private_key IS NOT NULL",
  ).get() as { count: number };
  if (remaining.count !== 0) {
    throw new Error(`Wallet private key scrub verification failed: ${remaining.count}`);
  }

  const pending = sqlite.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'operator_wallet_key_vacuum_pending'",
  ).get();
  if (changes === 0 && !pending) return;

  // VACUUM must run after the scrub transaction has committed.
  sqlite.exec("VACUUM");
  checkpointWalletKeyScrub(sqlite);
  sqlite.exec("DROP TABLE operator_wallet_key_vacuum_pending");
  try {
    // Dropping the flag writes another WAL frame; empty that WAL as well.
    checkpointWalletKeyScrub(sqlite);
  } catch (error) {
    // Compaction already succeeded, but a failed final checkpoint should
    // also leave durable retry state and propagate out of store creation.
    sqlite.exec("CREATE TABLE IF NOT EXISTS operator_wallet_key_vacuum_pending (pending INTEGER)");
    throw error;
  }
}

function checkpointWalletKeyScrub(sqlite: Database.Database): void {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 3; attempt++) {
    const [result] = sqlite.pragma("wal_checkpoint(TRUNCATE)") as Array<{
      busy: number; log: number; checkpointed: number;
    }>;
    // Non-WAL databases report log = checkpointed = -1, which is clean.
    if (result?.busy === 0 && result.log === result.checkpointed) return;
    if (attempt < 2) Atomics.wait(wait, 0, 0, 10);
  }
  throw new Error("Wallet private key scrub checkpoint failed");
}

/**
 * Add a column to an existing table only if not already present.
 * SQLite's `ALTER TABLE ADD COLUMN` is non-idempotent and throws on
 * re-run; the pragma_table_info query lets us skip if present.
 */
function safeAddColumn(
  sqlite: Database.Database,
  table: string,
  column: string,
  type: string,
): void {
  const cols = sqlite
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return;
  sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
