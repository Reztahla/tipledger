export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      audit_events: {
        Row: {
          action: string
          actor_id: string | null
          after_state: Json | null
          before_state: Json | null
          created_at: string
          entity_id: string
          entity_type: string
          household_id: string
          id: string
          reason: string | null
          updated_at: string
        }
        Insert: {
          action: string
          actor_id?: string | null
          after_state?: Json | null
          before_state?: Json | null
          created_at?: string
          entity_id: string
          entity_type: string
          household_id: string
          id?: string
          reason?: string | null
          updated_at?: string
        }
        Update: {
          action?: string
          actor_id?: string | null
          after_state?: Json | null
          before_state?: Json | null
          created_at?: string
          entity_id?: string
          entity_type?: string
          household_id?: string
          id?: string
          reason?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "audit_events_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      household_members: {
        Row: {
          created_at: string
          household_id: string
          id: string
          role: string
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          household_id: string
          id?: string
          role: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          household_id?: string
          id?: string
          role?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "household_members_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      households: {
        Row: {
          created_at: string
          currency: string
          id: string
          ledger_started_on: string | null
          name: string
          timezone: string
          updated_at: string
          week_starts_on: number
        }
        Insert: {
          created_at?: string
          currency?: string
          id?: string
          ledger_started_on?: string | null
          name: string
          timezone?: string
          updated_at?: string
          week_starts_on?: number
        }
        Update: {
          created_at?: string
          currency?: string
          id?: string
          ledger_started_on?: string | null
          name?: string
          timezone?: string
          updated_at?: string
          week_starts_on?: number
        }
        Relationships: []
      }
      import_runs: {
        Row: {
          applied_at: string | null
          applied_by: string | null
          canonical_shift_count: number
          created_at: string
          household_id: string
          id: string
          reconciliation: Json
          report_sha256: string
          source_file_count: number
          source_line_count: number
          status: string
          updated_at: string
          warning_count: number
        }
        Insert: {
          applied_at?: string | null
          applied_by?: string | null
          canonical_shift_count?: number
          created_at?: string
          household_id: string
          id?: string
          reconciliation?: Json
          report_sha256: string
          source_file_count?: number
          source_line_count?: number
          status: string
          updated_at?: string
          warning_count?: number
        }
        Update: {
          applied_at?: string | null
          applied_by?: string | null
          canonical_shift_count?: number
          created_at?: string
          household_id?: string
          id?: string
          reconciliation?: Json
          report_sha256?: string
          source_file_count?: number
          source_line_count?: number
          status?: string
          updated_at?: string
          warning_count?: number
        }
        Relationships: [
          {
            foreignKeyName: "import_runs_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      ledger_allocation_rule_households: {
        Row: {
          adopted_at: string
          household_id: string
          reason: string
        }
        Insert: {
          adopted_at?: string
          household_id: string
          reason: string
        }
        Update: {
          adopted_at?: string
          household_id?: string
          reason?: string
        }
        Relationships: [
          {
            foreignKeyName: "ledger_allocation_rule_households_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: true
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      ledger_allocations: {
        Row: {
          accrual_transaction_id: string
          amount_cents: number
          created_at: string
          household_id: string
          id: string
          payout_transaction_id: string
          updated_at: string
        }
        Insert: {
          accrual_transaction_id: string
          amount_cents: number
          created_at?: string
          household_id: string
          id?: string
          payout_transaction_id: string
          updated_at?: string
        }
        Update: {
          accrual_transaction_id?: string
          amount_cents?: number
          created_at?: string
          household_id?: string
          id?: string
          payout_transaction_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "ledger_allocations_accrual_transaction_id_household_id_fkey"
            columns: ["accrual_transaction_id", "household_id"]
            isOneToOne: false
            referencedRelation: "ledger_transactions"
            referencedColumns: ["id", "household_id"]
          },
          {
            foreignKeyName: "ledger_allocations_payout_transaction_id_household_id_fkey"
            columns: ["payout_transaction_id", "household_id"]
            isOneToOne: false
            referencedRelation: "ledger_transactions"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
      ledger_payout_targets: {
        Row: {
          created_at: string
          from_date: string | null
          household_id: string
          id: string
          payout_transaction_id: string
          shift_id: string | null
          to_date: string | null
        }
        Insert: {
          created_at?: string
          from_date?: string | null
          household_id: string
          id?: string
          payout_transaction_id: string
          shift_id?: string | null
          to_date?: string | null
        }
        Update: {
          created_at?: string
          from_date?: string | null
          household_id?: string
          id?: string
          payout_transaction_id?: string
          shift_id?: string | null
          to_date?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "ledger_payout_targets_payout_transaction_id_household_id_fkey"
            columns: ["payout_transaction_id", "household_id"]
            isOneToOne: false
            referencedRelation: "ledger_transactions"
            referencedColumns: ["id", "household_id"]
          },
          {
            foreignKeyName: "ledger_payout_targets_shift_id_household_id_fkey"
            columns: ["shift_id", "household_id"]
            isOneToOne: false
            referencedRelation: "shifts"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
      ledger_transactions: {
        Row: {
          created_at: string
          created_by: string | null
          effective_on: string
          household_id: string
          id: string
          kind: string
          reason: string | null
          shift_id: string | null
          signed_amount_cents: number
          status: string
          updated_at: string
          version: number
          void_reason: string | null
          voided_at: string | null
          voided_by: string | null
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          effective_on: string
          household_id: string
          id?: string
          kind: string
          reason?: string | null
          shift_id?: string | null
          signed_amount_cents: number
          status?: string
          updated_at?: string
          version?: number
          void_reason?: string | null
          voided_at?: string | null
          voided_by?: string | null
        }
        Update: {
          created_at?: string
          created_by?: string | null
          effective_on?: string
          household_id?: string
          id?: string
          kind?: string
          reason?: string | null
          shift_id?: string | null
          signed_amount_cents?: number
          status?: string
          updated_at?: string
          version?: number
          void_reason?: string | null
          voided_at?: string | null
          voided_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "ledger_transactions_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ledger_transactions_shift_id_household_id_fkey"
            columns: ["shift_id", "household_id"]
            isOneToOne: false
            referencedRelation: "shifts"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
      planned_shifts: {
        Row: {
          cancelled_reason: string | null
          created_at: string
          end_minute: number | null
          ends_at: string | null
          external_uid: string
          first_seen_at: string
          household_id: string
          id: string
          last_seen_at: string
          source_id: string
          start_minute: number
          starts_at: string
          status: string
          updated_at: string
          work_date: string
        }
        Insert: {
          cancelled_reason?: string | null
          created_at?: string
          end_minute?: number | null
          ends_at?: string | null
          external_uid: string
          first_seen_at?: string
          household_id: string
          id?: string
          last_seen_at?: string
          source_id: string
          start_minute: number
          starts_at: string
          status?: string
          updated_at?: string
          work_date: string
        }
        Update: {
          cancelled_reason?: string | null
          created_at?: string
          end_minute?: number | null
          ends_at?: string | null
          external_uid?: string
          first_seen_at?: string
          household_id?: string
          id?: string
          last_seen_at?: string
          source_id?: string
          start_minute?: number
          starts_at?: string
          status?: string
          updated_at?: string
          work_date?: string
        }
        Relationships: [
          {
            foreignKeyName: "planned_shifts_source_id_household_id_fkey"
            columns: ["source_id", "household_id"]
            isOneToOne: false
            referencedRelation: "schedule_sources"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
      profiles: {
        Row: {
          created_at: string
          display_name: string
          email: string
          id: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          display_name: string
          email: string
          id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          display_name?: string
          email?: string
          id?: string
          updated_at?: string
        }
        Relationships: []
      }
      request_idempotency: {
        Row: {
          actor_id: string
          command_hash: string | null
          completed_at: string | null
          created_at: string
          household_id: string
          id: string
          idempotency_key: string
          operation: string
          response: Json | null
          updated_at: string
        }
        Insert: {
          actor_id: string
          command_hash?: string | null
          completed_at?: string | null
          created_at?: string
          household_id: string
          id?: string
          idempotency_key: string
          operation: string
          response?: Json | null
          updated_at?: string
        }
        Update: {
          actor_id?: string
          command_hash?: string | null
          completed_at?: string | null
          created_at?: string
          household_id?: string
          id?: string
          idempotency_key?: string
          operation?: string
          response?: Json | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "request_idempotency_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      schedule_sources: {
        Row: {
          attempt_generation: number
          completed_attempt_generation: number
          created_at: string
          created_by: string
          household_id: string
          id: string
          kind: string
          last_attempted_at: string | null
          last_error_code: string | null
          last_event_count: number | null
          last_synced_at: string | null
          link_version: number
          status: string
          updated_at: string
          url_hint: string
          vault_secret_id: string
        }
        Insert: {
          attempt_generation?: number
          completed_attempt_generation?: number
          created_at?: string
          created_by: string
          household_id: string
          id?: string
          kind?: string
          last_attempted_at?: string | null
          last_error_code?: string | null
          last_event_count?: number | null
          last_synced_at?: string | null
          link_version?: number
          status?: string
          updated_at?: string
          url_hint: string
          vault_secret_id: string
        }
        Update: {
          attempt_generation?: number
          completed_attempt_generation?: number
          created_at?: string
          created_by?: string
          household_id?: string
          id?: string
          kind?: string
          last_attempted_at?: string | null
          last_error_code?: string | null
          last_event_count?: number | null
          last_synced_at?: string | null
          link_version?: number
          status?: string
          updated_at?: string
          url_hint?: string
          vault_secret_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "schedule_sources_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: true
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      shift_deductions: {
        Row: {
          amount_cents: number
          created_at: string
          household_id: string
          id: string
          reason: string
          shift_id: string
          updated_at: string
        }
        Insert: {
          amount_cents: number
          created_at?: string
          household_id: string
          id?: string
          reason: string
          shift_id: string
          updated_at?: string
        }
        Update: {
          amount_cents?: number
          created_at?: string
          household_id?: string
          id?: string
          reason?: string
          shift_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "shift_deductions_shift_id_household_id_fkey"
            columns: ["shift_id", "household_id"]
            isOneToOne: false
            referencedRelation: "shifts"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
      shift_tips: {
        Row: {
          cash_cents: number
          created_at: string
          due_back_cents: number
          household_id: string
          id: string
          shift_id: string
          updated_at: string
        }
        Insert: {
          cash_cents?: number
          created_at?: string
          due_back_cents?: number
          household_id: string
          id?: string
          shift_id: string
          updated_at?: string
        }
        Update: {
          cash_cents?: number
          created_at?: string
          due_back_cents?: number
          household_id?: string
          id?: string
          shift_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "shift_tips_shift_id_household_id_fkey"
            columns: ["shift_id", "household_id"]
            isOneToOne: false
            referencedRelation: "shifts"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
      shifts: {
        Row: {
          created_at: string
          created_by: string
          delete_reason: string | null
          deleted_at: string | null
          deleted_by: string | null
          household_id: string
          id: string
          note: string | null
          status: string
          updated_at: string
          version: number
          work_date: string
        }
        Insert: {
          created_at?: string
          created_by: string
          delete_reason?: string | null
          deleted_at?: string | null
          deleted_by?: string | null
          household_id: string
          id?: string
          note?: string | null
          status?: string
          updated_at?: string
          version?: number
          work_date: string
        }
        Update: {
          created_at?: string
          created_by?: string
          delete_reason?: string | null
          deleted_at?: string | null
          deleted_by?: string | null
          household_id?: string
          id?: string
          note?: string | null
          status?: string
          updated_at?: string
          version?: number
          work_date?: string
        }
        Relationships: [
          {
            foreignKeyName: "shifts_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      source_documents: {
        Row: {
          created_at: string
          filename: string
          household_id: string
          id: string
          metadata: Json
          source_path: string | null
          source_sha256: string | null
          updated_at: string
        }
        Insert: {
          created_at?: string
          filename: string
          household_id: string
          id?: string
          metadata?: Json
          source_path?: string | null
          source_sha256?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          filename?: string
          household_id?: string
          id?: string
          metadata?: Json
          source_path?: string | null
          source_sha256?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "source_documents_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      source_entries: {
        Row: {
          correction: Json | null
          created_at: string
          household_id: string
          id: string
          line_end: number
          line_start: number
          linked_entity_id: string | null
          linked_entity_type: string | null
          original_text: string
          parse_status: string
          source_document_id: string
          updated_at: string
        }
        Insert: {
          correction?: Json | null
          created_at?: string
          household_id: string
          id?: string
          line_end: number
          line_start: number
          linked_entity_id?: string | null
          linked_entity_type?: string | null
          original_text: string
          parse_status: string
          source_document_id: string
          updated_at?: string
        }
        Update: {
          correction?: Json | null
          created_at?: string
          household_id?: string
          id?: string
          line_end?: number
          line_start?: number
          linked_entity_id?: string | null
          linked_entity_type?: string | null
          original_text?: string
          parse_status?: string
          source_document_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "source_entries_source_document_id_household_id_fkey"
            columns: ["source_document_id", "household_id"]
            isOneToOne: false
            referencedRelation: "source_documents"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
      wage_rates: {
        Row: {
          created_at: string
          effective_from: string
          effective_to: string | null
          household_id: string
          id: string
          rate_cents_per_hour: number
          role: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          effective_from: string
          effective_to?: string | null
          household_id: string
          id?: string
          rate_cents_per_hour: number
          role: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          effective_from?: string
          effective_to?: string | null
          household_id?: string
          id?: string
          rate_cents_per_hour?: number
          role?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "wage_rates_household_id_fkey"
            columns: ["household_id"]
            isOneToOne: false
            referencedRelation: "households"
            referencedColumns: ["id"]
          },
        ]
      }
      work_segments: {
        Row: {
          created_at: string
          duration_minutes: number
          end_minute: number
          household_id: string
          id: string
          rate_cents_per_hour: number
          role: string
          shift_id: string
          start_minute: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          duration_minutes: number
          end_minute: number
          household_id: string
          id?: string
          rate_cents_per_hour: number
          role: string
          shift_id: string
          start_minute: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          duration_minutes?: number
          end_minute?: number
          household_id?: string
          id?: string
          rate_cents_per_hour?: number
          role?: string
          shift_id?: string
          start_minute?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "work_segments_shift_id_household_id_fkey"
            columns: ["shift_id", "household_id"]
            isOneToOne: false
            referencedRelation: "shifts"
            referencedColumns: ["id", "household_id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      append_financial_audit_event: {
        Args: {
          p_action: string
          p_actor_id: string
          p_after_state: Json
          p_before_state: Json
          p_entity_id: string
          p_entity_type: string
          p_household_id: string
          p_reason?: string
        }
        Returns: undefined
      }
      apply_household_allocations: {
        Args: { p_household_id: string }
        Returns: Json
      }
      apply_schedule_sync: {
        Args: {
          p_attempt_generation: number
          p_events: Json
          p_fetched_at: string
          p_link_version: number
          p_source_id: string
        }
        Returns: Json
      }
      begin_idempotent_command: {
        Args: {
          p_actor_id: string
          p_command_hash: string
          p_household_id: string
          p_idempotency_key: string
          p_operation: string
        }
        Returns: Json
      }
      business_minute: { Args: { p_clock_minute: number }; Returns: number }
      calendar_shift_snapshot: { Args: { p_shift_id: string }; Returns: Json }
      complete_idempotent_command: {
        Args: {
          p_actor_id: string
          p_household_id: string
          p_idempotency_key: string
          p_operation: string
          p_response: Json
        }
        Returns: undefined
      }
      compute_household_allocations: {
        Args: { p_household_id: string; p_targets?: Json }
        Returns: {
          amount_cents: number
          claim_id: string
          payout_id: string
        }[]
      }
      create_wage_rate: { Args: { p_command: Json }; Returns: Json }
      edmonton_business_date: { Args: { p_instant: string }; Returns: string }
      edmonton_local_time: { Args: { p_instant: string }; Returns: string }
      edmonton_minute_of_day: { Args: { p_instant: string }; Returns: number }
      get_analytics_report: {
        Args: {
          p_end_date: string
          p_household_id: string
          p_roles: string[]
          p_start_date: string
        }
        Returns: Json
      }
      get_calendar_shift: { Args: { p_shift_id: string }; Returns: Json }
      get_canonical_export_dataset: {
        Args: { p_household_id: string }
        Returns: Json
      }
      get_home_report: {
        Args: {
          p_end_date: string
          p_household_id: string
          p_roles: string[]
          p_start_date: string
        }
        Returns: Json
      }
      get_payout_allocations: {
        Args: { p_household_id: string }
        Returns: Json
      }
      get_payout_ledger: { Args: { p_household_id: string }; Returns: Json }
      get_schedule_feed_status: {
        Args: { p_household_id: string }
        Returns: Json
      }
      get_tax_year_summary: {
        Args: { p_household_id: string; p_year: number }
        Returns: Json
      }
      household_payout_targets: {
        Args: { p_household_id: string }
        Returns: Json
      }
      household_uses_allocation_rule: {
        Args: { p_household_id: string }
        Returns: boolean
      }
      initialize_wage_rates: { Args: { p_command: Json }; Returns: Json }
      is_household_editor: {
        Args: { p_household_id: string }
        Returns: boolean
      }
      is_household_member: {
        Args: { p_household_id: string }
        Returns: boolean
      }
      ledger_transaction_snapshot: {
        Args: { p_transaction_id: string }
        Returns: Json
      }
      list_audit_events: {
        Args: {
          p_cursor_created_at?: string
          p_cursor_id?: string
          p_entity_types: string[]
          p_household_id: string
          p_limit: number
          p_operations: string[]
        }
        Returns: Json
      }
      list_calendar_shifts: {
        Args: {
          p_end_date: string
          p_household_id: string
          p_payout_state: string
          p_provenance: string
          p_roles: string[]
          p_start_date: string
          p_statuses: string[]
        }
        Returns: Json
      }
      list_calendar_shifts_page: {
        Args: {
          p_cursor_id?: string
          p_cursor_work_date?: string
          p_end_date: string
          p_household_id: string
          p_limit?: number
          p_payout_state: string
          p_provenance: string
          p_roles: string[]
          p_start_date: string
          p_statuses: string[]
        }
        Returns: Json
      }
      list_household_members: {
        Args: { p_household_id: string }
        Returns: Json
      }
      list_planned_shifts: {
        Args: { p_from: string; p_household_id: string; p_to: string }
        Returns: Json
      }
      list_schedule_sync_targets: { Args: never; Returns: Json }
      list_wage_rates: { Args: { p_household_id: string }; Returns: Json }
      lock_financial_household: {
        Args: { p_household_id: string }
        Returns: undefined
      }
      mark_schedule_sync_attempted: {
        Args: { p_link_version: number; p_source_id: string }
        Returns: number | null
      }
      normalize_schedule_feed_url: { Args: { p_url: string }; Returns: string }
      planned_shift_is_logged: {
        Args: {
          p_planned: Database["public"]["Tables"]["planned_shifts"]["Row"]
        }
        Returns: boolean
      }
      preview_household_reallocation: {
        Args: { p_household_id: string; p_targets?: Json }
        Returns: Json
      }
      reallocate_household: {
        Args: {
          p_approved_digest: string
          p_household_id: string
          p_reason: string
        }
        Returns: Json
      }
      recompute_planned_shift_times: { Args: never; Returns: number }
      record_ledger_transaction: { Args: { p_command: Json }; Returns: Json }
      record_schedule_sync_failure: {
        Args: {
          p_attempt_generation: number
          p_attempted_at: string
          p_error_code: string
          p_link_version: number
          p_source_id: string
        }
        Returns: boolean
      }
      remove_schedule_feed: { Args: { p_household_id: string }; Returns: Json }
      require_analytics_safe_integer: {
        Args: { p_value: number }
        Returns: number
      }
      require_command_date: {
        Args: { p_label: string; p_value: Json }
        Returns: string
      }
      require_command_integer: {
        Args: {
          p_label: string
          p_maximum?: number
          p_minimum?: number
          p_value: Json
        }
        Returns: number
      }
      require_command_uuid: {
        Args: { p_label: string; p_value: Json }
        Returns: string
      }
      restore_shift: {
        Args: {
          p_expected_version: number
          p_idempotency_key: string
          p_reason: string
          p_shift_id: string
        }
        Returns: Json
      }
      lookup_completed_shift_save: { Args: { p_command: Json }; Returns: Json }
      save_shift: { Args: { p_command: Json }; Returns: Json }
      schedule_feed_status_json: {
        Args: {
          p_source: Database["public"]["Tables"]["schedule_sources"]["Row"]
        }
        Returns: Json
      }
      set_payout_targets: {
        Args: { p_payout_id: string; p_reason?: string; p_targets: Json }
        Returns: Json
      }
      set_schedule_feed: { Args: { p_command: Json }; Returns: Json }
      shift_snapshot: { Args: { p_shift_id: string }; Returns: Json }
      soft_delete_shift: {
        Args: {
          p_expected_version: number
          p_idempotency_key: string
          p_reason: string
          p_shift_id: string
        }
        Returns: Json
      }
      validate_payout_targets: {
        Args: { p_household_id: string; p_targets: Json }
        Returns: undefined
      }
      void_ledger_transaction: { Args: { p_command: Json }; Returns: Json }
      wage_rate_snapshot: { Args: { p_rate_id: string }; Returns: Json }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const

