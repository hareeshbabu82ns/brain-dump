"""Object storage (Garage or MinIO, S3 API)."""
from functools import lru_cache

from .config import settings


@lru_cache(maxsize=1)
def _s3():
    import boto3
    return boto3.client("s3", endpoint_url=settings.s3_endpoint or None,
                        aws_access_key_id=settings.s3_access_key or None,
                        aws_secret_access_key=settings.s3_secret_key or None)


def get_bytes(key: str) -> bytes:
    return _s3().get_object(Bucket=settings.s3_bucket, Key=key)["Body"].read()
