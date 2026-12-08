import { Button } from 'chia-gaming-ui/components/button';

interface GameBottomBarProps {
  buttonText: string;
  isDisabled: boolean;
  doHandleMakeMove: () => void;
}

const GameBottomBar = ({ buttonText, isDisabled, doHandleMakeMove }: GameBottomBarProps) => {
  return (
    <Button onClick={doHandleMakeMove} disabled={isDisabled} className="font-bold">
      {buttonText}
    </Button>
  );
};

export default GameBottomBar;
