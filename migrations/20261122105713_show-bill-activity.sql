-- Keep historic payment_help observations while recording the new manual bill
-- action accurately. Device observations still cannot claim saved outcomes.
ALTER TABLE public.saathi_worker_activity
  DROP CONSTRAINT saathi_worker_activity_action_check;
ALTER TABLE public.saathi_worker_activity
  ADD CONSTRAINT saathi_worker_activity_action_check CHECK (action IN (
    'directions','location','arrival','photo_picker','photo_selection','photo_upload',
    'code_verification','start_cleaning','payment_help','show_bill','finish_job',
    'issue_report','navigation','visibility','scenario_setup','simulated_journey',
    'call_request','recording_playback'
  ));
