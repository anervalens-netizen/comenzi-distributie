#!/usr/bin/env python3
import json
import os
import sys
from business_import_stage import validate_private_stage
from business_import_delta import build
import import_trace

if __name__ == '__main__':
    os.umask(0o077)
    try:
        root, context = validate_private_stage()
        if context.get('phase') != 'calculated': raise ValueError('Private import is not calculated')
        json.load(sys.stdin)
        print(json.dumps(build(root / 'context.json'), separators=(',', ':')))
        import_trace.dump()
    except Exception as error:
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
        sys.exit(1)
