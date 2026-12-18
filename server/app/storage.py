"""Object storage (S3 API: RustFS in docker-compose, or Garage)."""
from functools import lru_cache

from .config import settings


@lru_cache(maxsize=1)
def _s3():
    import boto3
    return boto3.client("s3", endpoint_url=settings.s3_endpoint or None,
                        aws_access_key_id=settings.s3_access_key or None,
                        aws_secret_access_key=settings.s3_secret_key or None)


@lru_cache(maxsize=1)
def _ensure_bucket() -> None:
    """Create the bucket on first write, so a fresh store needs no setup step."""
    from botocore.exceptions import ClientError
    s3 = _s3()
    try:
        s3.head_bucket(Bucket=settings.s3_bucket)
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") not in ("404", "NoSuchBucket", "NotFound"):
            raise
        s3.create_bucket(Bucket=settings.s3_bucket)


def put_bytes(key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
    _ensure_bucket()
    _s3().put_object(Bucket=settings.s3_bucket, Key=key, Body=data, ContentType=content_type)


def get_bytes(key: str) -> bytes:
    return _s3().get_object(Bucket=settings.s3_bucket, Key=key)["Body"].read()


def delete(key: str) -> None:
    _s3().delete_object(Bucket=settings.s3_bucket, Key=key)
