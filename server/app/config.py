from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    database_url: str
    master_key: str = ""
    s3_endpoint: str = ""
    s3_bucket: str = "braindump"
    s3_access_key: str = ""
    s3_secret_key: str = ""
    ollama_url: str = ""
    asr_worker_url: str = ""
    asr_timeout_seconds: int = 3600   # longest wait for one recording on the Mac


settings = Settings()
