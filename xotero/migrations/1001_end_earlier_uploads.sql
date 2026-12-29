INSERT INTO public.blob_retirements (blob_key, not_before)
SELECT keys.sha256,
       clock_timestamp() + (greatest(policy.max_issued_presign_ttl, 3600) + 60) * interval '1 second'
FROM (SELECT DISTINCT sha256 FROM public.uploads) AS keys
CROSS JOIN public.storage_policy AS policy
WHERE policy.singleton
  AND NOT EXISTS (
      SELECT 1 FROM public.files
      WHERE files.sha256 = keys.sha256 AND NOT files.missing
  )
ON CONFLICT (blob_key) DO UPDATE
SET not_before = greatest(blob_retirements.not_before, excluded.not_before)
WHERE blob_retirements.mark IS NULL;

DELETE FROM public.uploads;
