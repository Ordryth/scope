"""Check which image pulls receive the launcher's ECR credentials."""
import base64
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest import TestCase
from unittest.mock import Mock

spec = spec_from_file_location("gpu_launcher", Path(__file__).resolve().parents[1] / "gpu/run.py")
launcher = module_from_spec(spec)
spec.loader.exec_module(launcher)


class RegistryTests(TestCase):
    registry = "123456789012.dkr.ecr.us-east-1.amazonaws.com"

    def setUp(self):
        self.docker = Mock()
        self.aws = Mock()
        self.entry = {
            "proxyEndpoint": "https://" + self.registry,
            "authorizationToken": base64.b64encode(b"AWS:test-token").decode(),
        }
        self.aws.client.return_value.get_authorization_token.return_value = {"authorizationData": [self.entry]}

    def pull(self, image):
        return launcher.pull(self.docker, image, self.registry, self.aws)

    def test_hub_references_use_no_ecr_credentials(self):
        for image in ("ubuntu:24.04", "library/ubuntu:24.04", "docker.io/library/ubuntu:24.04"):
            self.pull(image)
            expected = image if image == "docker.io/library/ubuntu:24.04" else "docker.io/" + image
            self.docker.images.pull.assert_called_with(expected, auth_config=None)
        self.aws.client.assert_not_called()

    def test_configured_ecr_digest_uses_issued_token(self):
        image = self.registry + "/scope/models@sha256:" + "a" * 64
        self.pull(image)
        self.docker.images.pull.assert_called_once_with(image, auth_config={"username": "AWS", "password": "test-token"})

    def test_other_registry_is_rejected_before_authorization(self):
        with self.assertRaisesRegex(ValueError, "Unsupported model registry"):
            self.pull("registry.example.org/team/model:latest")
        self.aws.client.assert_not_called()
        self.docker.images.pull.assert_not_called()

    def test_token_for_different_registry_is_never_used(self):
        self.entry["proxyEndpoint"] = "https://123456789012.dkr.ecr.eu-west-1.amazonaws.com"
        with self.assertRaisesRegex(ValueError, "authorization endpoint"):
            self.pull(self.registry + "/scope/model:release")
        self.docker.images.pull.assert_not_called()
