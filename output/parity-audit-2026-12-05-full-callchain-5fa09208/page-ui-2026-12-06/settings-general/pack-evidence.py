"""Pack large capture JSON byte-for-byte; keep raw local files out of delivery."""
import gzip
import hashlib
import json
from pathlib import Path

BASE = Path(__file__).resolve().parent
LIMIT = 1024 * 1024
GENERATED = {'SHA256SUMS', 'DELIVERY_FILES.txt', 'compressed-evidence.json'}

def digest(raw):
    return hashlib.sha256(raw).hexdigest()

def main():
    records = []
    # Captures write JSON; packaging is deliberately a separate, reproducible step.
    for source in sorted(BASE.rglob('*.json')):
        if source.name in GENERATED or source.stat().st_size <= LIMIT:
            continue
        raw = source.read_bytes()
        packed = gzip.compress(raw, compresslevel=9, mtime=0)
        assert gzip.decompress(packed) == raw
        target = source.with_name(source.name + '.gz')
        target.write_bytes(packed)
        records.append({'rawPath': str(source.relative_to(BASE)),
                        'deliveryPath': str(target.relative_to(BASE)),
                        'rawBytes': len(raw), 'gzipBytes': len(packed),
                        'rawSha256': digest(raw), 'gzipSha256': digest(packed),
                        'decompressedSha256': digest(gzip.decompress(packed)),
                        'rawExcludedFromDelivery': True})
    # Allow refreshing the manifest from a delivered checkout containing only gzip.
    for target in sorted(BASE.rglob('*.json.gz')):
        if target.with_suffix('').exists():
            continue
        packed = target.read_bytes()
        raw = gzip.decompress(packed)
        records.append({'rawPath': str(target.with_suffix('').relative_to(BASE)),
                        'deliveryPath': str(target.relative_to(BASE)),
                        'rawBytes': len(raw), 'gzipBytes': len(packed),
                        'rawSha256': digest(raw), 'gzipSha256': digest(packed),
                        'decompressedSha256': digest(raw), 'rawExcludedFromDelivery': True})
    records.sort(key=lambda row: row['rawPath'])
    (BASE / 'compressed-evidence.json').write_text(json.dumps({
        'format': 'gzip, level 9, mtime 0; decompression reproduces the original bytes',
        'thresholdBytes': LIMIT,
        'rawFilesRemainLocalOnly': True,
        'records': records,
    }, ensure_ascii=False, indent=2) + '\n')
    excluded = {record['rawPath'] for record in records}
    delivery = sorted({str(p.relative_to(BASE)) for p in BASE.rglob('*')
                       if p.is_file() and str(p.relative_to(BASE)) not in excluded
                       and p.name not in {'SHA256SUMS', 'DELIVERY_FILES.txt'}
                       and '__pycache__' not in p.parts and not p.name.endswith('.pyc')
                       and not any(part.startswith('runtime-') for part in p.parts)}
                      | {'SHA256SUMS', 'DELIVERY_FILES.txt'})
    (BASE / 'DELIVERY_FILES.txt').write_text('\n'.join(delivery) + '\n')
    (BASE / 'SHA256SUMS').write_text('\n'.join(
        digest((BASE / name).read_bytes()) + '  ' + name
        for name in delivery if name != 'SHA256SUMS') + '\n')
    print(json.dumps({'packedFileCount': len(records), 'rawBytes': sum(r['rawBytes'] for r in records),
                      'gzipBytes': sum(r['gzipBytes'] for r in records),
                      'deliveryFileCount': len(delivery), 'excludedRawFiles': sorted(excluded)}, ensure_ascii=False))

if __name__ == '__main__':
    main()
