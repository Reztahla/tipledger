begin;
select plan(4);

select hasnt_function('public', 'apply_import', array['uuid', 'text', 'jsonb'], 'the retired import RPC no longer exists');
select hasnt_function('public', 'apply_import', 'no apply_import function remains with any argument list');
select has_table('public', 'import_runs', 'import provenance is kept after the importer is retired');
select has_table('public', 'source_documents', 'source documents are kept after the importer is retired');

select * from finish();
rollback;
