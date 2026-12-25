import type { ButtonHTMLAttributes } from 'react';

interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type'> {
  variant: 'primary' | 'text' | 'icon';
}

export function Button({ variant, ...props }: ButtonProps) {
  return <button type="button" className="ta-btn" data-variant={variant} {...props} />;
}
